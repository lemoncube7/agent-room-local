// 아이콘을 바꿀 때 이 값을 올리면 매니페스트·알림 아이콘 주소가 달라져 폰이 새 파일을 받는다(설치된 홈 화면 앱은 재설치가 필요).
export const iconVersion = '2';

export const manifest = {
  id: '/',
  name: 'Agent Room 원격',
  short_name: 'Agent Room',
  lang: 'ko',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0f1117',
  theme_color: '#0f1117',
  icons: [192, 512].map(size => ({
    src: '/icons/' + size + '.png?v=' + iconVersion,
    sizes: size + 'x' + size,
    type: 'image/png',
    purpose: 'any maskable'
  }))
};

export const serviceWorker = `
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  let data;
  try { data=event.data?.json(); } catch {}
  // badge는 상태바 작은 아이콘: 흰 실루엣 PNG여야 한다(컬러 아이콘은 흰 박스로 보임).
  // tag를 방별로 둬서 같은 방 알림은 최신 것으로 교체하고, 다른 방 알림은 따로 쌓인다.
  const room=data?.room;
  const item=data?.item;
  const preview=typeof room==='string'&&room&&item?.id&&['message','approval','question'].includes(item.kind)
    ? {room,kind:item.kind,id:String(item.id),title:data.title||'Agent Room',body:data.body||'',at:Date.now()} : null;
  const save=preview?(async()=>{
    const cache=await caches.open('agent-room-push-previews-v1');
    const key='/__agent_room_push_preview__/'+encodeURIComponent(JSON.stringify([room,preview.kind,preview.id]));
    await cache.put(key,new Response(JSON.stringify(preview)));
    const keys=await cache.keys();
    await Promise.all(keys.slice(0,Math.max(0,keys.length-64)).map(key=>cache.delete(key)));
    const list=await self.clients.matchAll({type:'window'});
    list.forEach(client=>client.postMessage({type:'agent-room-push-preview',preview}));
  })().catch(()=>{}):Promise.resolve();
  const urgent=item?.kind==='approval'||item?.kind==='question';
  const kindTag=item?.kind==='approval'?'approval-':item?.kind==='question'?'question-':'';
  event.waitUntil(Promise.all([save,self.registration.showNotification(data?.title || 'Agent Room', {
    body: data?.body || '새 답변이 도착했어요.',
    badge: '/icons/badge.png?v=${iconVersion}',
    tag: data?.tag || ('agent-room-' + kindTag + (data?.room || 'reply')), renotify: true, requireInteraction: urgent, ...(urgent ? { vibrate: [250, 100, 250, 100, 250] } : {}), timestamp: Date.now(),data:{room}
  })]));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    const open = list.find(c => new URL(c.url).origin === self.location.origin);
    const room=event.notification.data?.room;
    if(open){if(room)open.postMessage({type:'agent-room-open-push-room',room});return open.focus();}
    return self.clients.openWindow(room?'/?pushRoom='+encodeURIComponent(room):'/');
  }));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || url.origin !== self.location.origin || url.pathname !== '/') return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Agent Room</title><body style="margin:24px;background:#0f1117;color:#e8eaf0;font:16px system-ui"><h1>인터넷 연결이 끊겼어요</h1><p>연결을 확인한 뒤 다시 열어 주세요.</p><a href="/" style="color:#a9bfff">다시 연결</a></body></html>',
    {status: 503, headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}}
  )));
});
`;
