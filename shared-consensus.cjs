'use strict';

const {digestData}=require('./shared-replication.cjs');

// Site supplies fenced metadata. Callers supply the authenticated, pinned peer transport.
function createSharedConsensus({journal, client, room, key, deviceId, readPeerEntries=async()=>[]}) {
  let operation = Promise.resolve();
  function exclusive(action) {
    const next = operation.then(action);
    operation = next.catch(()=>{});
    return next;
  }
  const point = state=>({epoch:state.epoch,seq:state.seq,hash:state.hash});
  const sameHead = (a,b)=>a.seq===b.seq&&a.hash===b.hash;
  const failure = (status,code,message)=>Object.assign(Error(message),{status,code});

  async function restore(state) {
    let head=journal.bootstrap(room);
    if (state.mode!=='mesh') return head;
    journal.observeEpoch(room,state.epoch);
    if (sameHead(head,state)) return head;
    if (head.seq>=state.seq) throw failure(409,'checkpoint_conflict','Local history conflicts with the Site checkpoint.');

    const pending=journal.pending(room);
    if (pending?.seq===state.seq&&pending.hash===state.hash) return journal.promote(room,point(state));

    const backup=[];
    for (let after=head.seq;after<state.seq;) {
      const {items}=await client.backup(room,key,after);
      if (!items.length) break;
      for (const item of items) if (item.seq<=state.seq) backup.push(item.backup);
      const next=items.at(-1).seq;
      if (!Number.isSafeInteger(next)||next<=after) throw Error('Invalid shared backup page');
      after=next;
    }
    const peer=await readPeerEntries(state,head.seq);
    const byHash=new Map();
    for (const delivered of [...backup,...peer]) {
      if (delivered?.entry?.hash) byHash.set(delivered.entry.hash,delivered);
    }
    // Select the chain backwards from the authenticated Site checkpoint.
    const chain=[];
    let expected=state.hash;
    for (let seq=state.seq;seq>head.seq;seq--) {
      const delivered=byHash.get(expected);
      if (!delivered||delivered.entry.seq!==seq)
        throw failure(409,'replica_recovery_pending','A device holding the committed history must reconnect.');
      chain.push(delivered);
      expected=delivered.entry.previousHash;
    }
    if (expected!==head.hash) throw failure(409,'checkpoint_conflict','Recovered history does not extend the local checkpoint.');
    journal.recover(room,point(state),chain.reverse());
    head=journal.getHead(room);
    return head;
  }

  function refresh() {
    return exclusive(async()=>{
      const state=await client.checkpoint(room,key);
      const head=await restore(state);
      return {state,head};
    });
  }

  function elect(addresses,{activate=false}={}) {
    return exclusive(async()=>{
      const prior=await client.checkpoint(room,key);
      const head=await restore(prior);
      const state=await client.elect(room,key,{
        fingerprint:addresses.fingerprint,candidates:addresses.candidates,
        lastSeq:head.seq,lastHash:head.hash,...(activate?{activate:true}:{})
      });
      await restore(state);
      return state;
    });
  }

  function acknowledgeFromLeader(delivered,peerDeviceId) {
    return exclusive(async()=>{
      const state=await client.checkpoint(room,key);
      const {entry,data}=delivered;
      if (state.mode!=='mesh'||state.leader?.deviceId!==peerDeviceId||peerDeviceId===deviceId||
          entry.epoch!==state.epoch)
        throw failure(409,'stale_epoch','The replica proposal is not from the current hub.');
      await restore(state);
      const staged=journal.stage(room,entry,data);
      await client.acknowledgeReplica(room,key,{epoch:staged.epoch,seq:staged.seq,hash:staged.hash});
      return staged;
    });
  }

  function propose(event,data) {
    return exclusive(async()=>{
      const state=await client.checkpoint(room,key);
      const head=await restore(state);
      if (state.mode!=='mesh'||state.leader?.deviceId!==deviceId)
        throw failure(409,'stale_epoch','Only the current hub can commit shared history.');
      if (event.kind==='message') {
        const earlier=journal.findRequest(room,event.deviceId,event.requestId);
        if (earlier) {
          if (earlier.text!==event.text||JSON.stringify(earlier.attachments||[])!==JSON.stringify(event.attachments||[]))
            throw failure(409,'request_conflict','Request ID was already used for a different message.');
          return earlier;
        }
      }
      const next={...event,roomId:room,seq:head.seq+1};
      const dataDigest=data===undefined?null:digestData(data);
      const entry=journal.stage(room,{epoch:state.epoch,seq:next.seq,previousHash:head.hash,event:next,dataDigest},data);
      const body={epoch:entry.epoch,previousSeq:head.seq,previousHash:head.hash,seq:entry.seq,hash:entry.hash};
      // Large attachments stay on the direct path and require a peer replica.
      if (state.eligible.length===1&&state.eligible[0]===deviceId&&data===undefined&&!next.attachments?.length)
        body.backup={entry};
      let committed;
      try { committed=await client.commitCheckpoint(room,key,body); }
      catch (error) {
        committed=await client.checkpoint(room,key).catch(()=>null);
        if (!committed||!sameHead(committed,entry)) throw error;
      }
      if (!sameHead(committed,entry)) throw failure(409,'checkpoint_conflict','Site did not commit the proposed entry.');
      await restore({...committed,mode:'mesh'});
      return entry.event;
    });
  }

  function pruneBackup() {
    return exclusive(async()=>{
      const state=await client.checkpoint(room,key);
      const head=await restore(state);
      if (state.mode!=='mesh'||state.leader?.deviceId!==deviceId||!state.backupCount) return null;
      return client.pruneBackup(room,key,{...head,epoch:state.epoch});
    });
  }

  return {refresh,elect,acknowledgeFromLeader,propose,pruneBackup};
}

module.exports={createSharedConsensus};
