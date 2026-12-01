'use strict';

const {configurationKey,createPcElection}=require('./shared-pc-election.cjs');
const {createVoteStore}=require('./shared-vote.cjs');
const {createMembershipStore}=require('./shared-membership.cjs');
const {digestData}=require('./shared-replication.cjs');

const point=entry=>({term:entry.epoch,seq:entry.seq,hash:entry.hash});
const denied=(message,code)=>Object.assign(Error(message),{status:409,code});

function createPcRoom({db,journal,deviceId,askVote,storeReplica,sendCommit=async()=>{}}) {
  const votes=createVoteStore(db);
  const membership=createMembershipStore(db);

  function readLocal(room) {
    const configuration=membership.read(room);
    if (!configuration) throw denied('The room has no committed voting configuration.','no_voting_configuration');
    const committed=point(journal.getHead(room));
    const pending=journal.pending(room);
    return {configuration,committed,tail:pending?point(pending):committed};
  }

  const election=createPcElection({deviceId,votes,readLocal,askVote,storeReplica});

  function receiveVote(link,who,request) {
    const room=link.server_room;
    const state=readLocal(room);
    if (who.deviceId!==request?.candidateId||request.configuration!==configurationKey(state.configuration))
      return {term:votes.read(room).term,granted:false};
    return votes.requestVote(room,{...state,self:deviceId},request);
  }

  function receiveReplica(link,who,{entry,data,configuration}) {
    const room=link.server_room;
    const state=readLocal(room);
    const vote=votes.read(room);
    if (configuration!==configurationKey(state.configuration)||
        vote.term!==entry?.term||vote.candidate!==who.deviceId)
      throw denied('The proposed entry is not from the voted hub in this term.','stale_replica');
    journal.observeEpoch(room,vote.term);
    const stored=journal.stage(room,{...entry,epoch:entry.term},data);
    return {term:stored.epoch,seq:stored.seq,hash:stored.hash,stored:true};
  }

  function receiveCommit(link,who,{term,seq,hash,configuration}) {
    const room=link.server_room;
    const state=readLocal(room);
    const vote=votes.read(room);
    if (configuration!==configurationKey(state.configuration)||vote.term!==term||vote.candidate!==who.deviceId)
      throw denied('The commit is not from the voted hub in this term.','stale_replica');
    journal.observeEpoch(room,term);
    return journal.promote(room,{epoch:term,seq,hash});
  }

  async function propose(room,term,event,data) {
    const {committed,configuration}=readLocal(room);
    const config=configurationKey(configuration);
    const seq=committed.seq+1;
    const dataDigest=data===undefined?null:digestData(data);
    const sameMessage=prior=>prior.kind==='message'&&event.kind==='message'&&prior.deviceId===event.deviceId&&
      prior.requestId===event.requestId&&prior.text===event.text&&
      JSON.stringify(prior.attachments??[])===JSON.stringify(event.attachments??[]);
    const earlier=event.kind==='message'?journal.findRequest(room,event.deviceId,event.requestId):null;
    if (earlier) {
      if (!sameMessage(earlier)) throw denied('The request ID already names a different message.','request_conflict');
      return earlier;
    }
    const pending=journal.pending(room);
    if (pending && (!sameMessage(pending.event)||pending.dataDigest!==dataDigest))
      throw denied('The previous room entry must be resolved before appending another.','pc_quorum_pending');
    const input={epoch:term,seq,previousHash:committed.hash,event:pending?.event??{...event,roomId:room,seq},dataDigest};
    let staged;
    let replicaIds=[];
    const request={term,seq,get hash(){return staged?.hash;},entry:input,data,configuration:config};
    const committedHere=await election.replicate(room,request,()=>{
      journal.observeEpoch(room,term);
      staged=journal.stage(room,input,data);
      request.entry={...staged,term};
    },(_,stored)=>{
      if (votes.read(room).term!==term||configurationKey(readLocal(room).configuration)!==config) return false;
      journal.promote(room,{epoch:term,seq,hash:staged.hash});
      replicaIds=stored.filter(id=>id!==deviceId);
      return true;
    });
    if (!committedHere) throw denied('Waiting for the room voting quorum.','pc_quorum_pending');
    await Promise.allSettled(replicaIds.map(async id=>sendCommit(id,room,{term,seq,hash:staged.hash,configuration:config})));
    return staged.event;
  }

  return {membership,elect:election.elect,receiveVote,receiveReplica,receiveCommit,propose};
}

module.exports={createPcRoom};
