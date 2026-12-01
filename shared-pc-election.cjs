'use strict';

const {hasVoteQuorum}=require('./shared-vote.cjs');

function configurationKey(config) {
  return JSON.stringify([
    config.seq??null,[...new Set(config.current)].sort(),
    config.next?[...new Set(config.next)].sort():null
  ]);
}

// The adapter persists local votes and proposals and authenticates remote replies.
// Configuration and log points are read from local durable state.
function createPcElection({deviceId,votes,readLocal,askVote,storeReplica}) {
  let operation=Promise.resolve();
  const leaders=new Map();
  const serialize=fn=>{
    const pending=operation.then(fn);
    operation=pending.catch(()=>{});
    return pending;
  };
  const members=config=>new Set([...config.current,...(config.next||[])]);

  async function solicit(config,call) {
    const received=await Promise.all([...members(config)].filter(id=>id!==deviceId).map(async id=>{
      try {return [id,await call(id)];}
      catch{return [id,null];}
    }));
    return received.filter(([,reply])=>reply);
  }

  function observe(room,term) {
    const observed=votes.observeTerm(room,term);
    if (observed.term>(leaders.get(room)?.term??Infinity)) leaders.delete(room);
    return observed;
  }

  function elect(room) {
    return serialize(async()=>{
      const local=readLocal(room);
      const configuration=configurationKey(local.configuration);
      const term=votes.read(room).term+1;
      const request={term,candidateId:deviceId,last:local.tail,prefix:local.committed,configuration};
      const own=votes.requestVote(room,{...local,self:deviceId},{...request,prefix:local.committed});
      if (!own.granted) return null;
      const replies=await solicit(local.configuration,id=>askVote(id,room,request));
      for (const [,reply] of replies) if (Number.isSafeInteger(reply.term)&&reply.term>term) observe(room,reply.term);
      if (votes.read(room).term!==term||configurationKey(readLocal(room).configuration)!==configuration) return null;
      const granted=[deviceId,...replies.filter(([,reply])=>reply.term===term&&reply.granted===true).map(([id])=>id)];
      if (!hasVoteQuorum(local.configuration,granted)) return null;
      leaders.set(room,{term,configuration});
      return {term,granted};
    });
  }

  function replicate(room,entry,storeLocal,commitLocal) {
    return serialize(async()=>{
      const authority=leaders.get(room);
      const local=readLocal(room);
      if (!authority||authority.term!==entry.term||
          votes.read(room).term!==authority.term||authority.configuration!==configurationKey(local.configuration)) return false;
      await storeLocal(entry);
      const replies=await solicit(local.configuration,id=>storeReplica(id,room,entry));
      for (const [,reply] of replies) if (Number.isSafeInteger(reply.term)&&reply.term>entry.term) observe(room,reply.term);
      if (leaders.get(room)!==authority||votes.read(room).term!==entry.term||
          configurationKey(readLocal(room).configuration)!==authority.configuration) return false;
      const stored=[deviceId,...replies.filter(([,reply])=>
        reply.term===entry.term&&reply.seq===entry.seq&&reply.hash===entry.hash&&reply.stored===true
      ).map(([id])=>id)];
      if (!hasVoteQuorum(local.configuration,stored)) return false;
      // A committing adapter must perform the final term check and commit in one local transaction.
      return commitLocal(entry,stored)===true;
    });
  }
  return {elect,replicate,observe};
}

module.exports={createPcElection,configurationKey};
