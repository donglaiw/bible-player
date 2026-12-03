/* Browser-only player. Audio and settings stay in IndexedDB on this device. */
const $ = id => document.getElementById(id);
const audio = $('audio');
let db, config, state, records = new Map(), queue = [];
let urls = new Map(), pending = new Map(), generation = 0, loadedKey = '', resumeAt = 0, lastSave = 0;
let saving = Promise.resolve(), currentLoad = null;
let joined = null, stallTimer, recovering = false, retryAvailable = true, needsReload = false, wantsPlayback = false;
let playlistActive = false;
const firstNewTestamentBook = Plan.canon.findIndex(([book])=>book==='Matthew');
const playlistTrack = {label:'My playlist'};
const maxJoinedBytes = 24 * 1024 * 1024;
const freshState = () => ({track:config.defaultTrack || config.tracks[0].id,start:config.startDate || Plan.dateKey(),positions:{},speed:1,repeat:'off',playlist:[],playlistPosition:{index:0,seconds:0},playlistRepeat:'off'});
const track = () => playlistActive ? playlistTrack : config.tracks.find(t=>t.id===state.track);
const position = () => playlistActive ? state.playlistPosition : (state.positions[state.track] ||= {day:0,index:0,seconds:0,date:Plan.dateKey()});
const repeatMode = () => playlistActive ? state.playlistRepeat : state.repeat;
const playbackLabel = action => `${action} ${playlistActive ? 'playlist' : 'reading'}`;
function report(error) { $('message').textContent = error.message || String(error); }
function save() {
  if (!db || !state) return Promise.resolve();
  const snapshot=JSON.parse(JSON.stringify(state));
  saving=saving.then(()=>Library.put(db,'settings',snapshot,'progress')).catch(()=>report(Error('Your position could not be saved. Check available phone storage.')));
  return saving;
}
function unload() {
  clearTimeout(stallTimer);
  generation++; currentLoad=null; loadedKey=''; resumeAt=0; wantsPlayback=false; audio.pause();
  if(joined) URL.revokeObjectURL(joined.url);
  joined=null; needsReload=false; audio.removeAttribute('src'); audio.load();
  for(const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear(); pending.clear();
}
function syncCalendar() {
  if(playlistActive) return;
  const t=track(), p=position(), today=Plan.dateKey();
  if(t.advance!=='completion' || t.type==='monthly') {
    const day=Plan.calendarDay(state.start,today);
    if(p.date!==today || p.day!==day) {
      unload(); Object.assign(p,{day,index:0,seconds:0,date:today}); save();
    }
  }
}
function render() {
  const t=track(), p=position();
  queue=playlistActive ? state.playlist : Library.reading(t,p.day);
  if(p.index>=queue.length) { p.index=0; p.seconds=0; loadedKey=''; }
  $('appTitle').textContent=playlistActive ? t.label : config.title;
  document.title=`${$('appTitle').textContent} · Offline`;
  $('playlistEditor').hidden=!playlistActive;
  for(const id of ['readingIntro','tracks','scheduleSettings']) $(id).hidden=playlistActive;
  const activePage=playlistActive ? 'playlistPage' : 'readingPage';
  const otherPage=playlistActive ? 'readingPage' : 'playlistPage';
  $(activePage).setAttribute('aria-current','page'); $(otherPage).removeAttribute('aria-current');
  if(!playlistActive) $('tracks').replaceChildren(...config.tracks.map(t=>{
    const button=document.createElement('button'); button.textContent=t.label;
    button.setAttribute('aria-pressed',String(t.id===state.track));
    button.onclick=()=>switchTrack(t.id); return button;
  }));
  if(playlistActive){
    $('dayLabel').textContent='';
    $('readingTitle').textContent=queue.length ? `${queue.length} chapter${queue.length===1?'':'s'} selected` : 'Your playlist is empty';
    $('planNote').textContent=queue.length ? '' : 'Choose chapters above to add them to your playlist.';
  } else {
    $('dayLabel').textContent=t.type==='monthly' ? `MONTHLY READING · ${Plan.dateKey()}` : `READING ${t.type==='sequential'?p.day%t.days+1:p.day+1}`;
    const groups=[];
    for(const c of queue) {
      const last=groups.at(-1);
      if(last && last.book===c.book && c.chapter===last.end+1) last.end=c.chapter;
      else groups.push({book:c.book,start:c.chapter,end:c.chapter});
    }
    $('readingTitle').textContent=groups.map(g=>`${g.book} ${g.start}${g.end===g.start?'':'–'+g.end}`).join(' · ') || 'No chapters scheduled today';
    $('planNote').textContent=t.type==='monthly' ? 'Every selected book each month. Daily portions adjust to the month’s length.' : t.advance==='completion' ? 'Your next reading waits until you finish this one.' : 'Today’s portion, selected from your plan start date.';
  }
  $('queue').replaceChildren(...queue.map((c,index)=>{
    const li=document.createElement('li'), button=document.createElement('button'), name=document.createElement('span'), status=document.createElement('small');
    name.textContent=`${c.book} ${c.chapter}`;
    const exists=records.has(Library.key(c.book,c.chapter));
    status.textContent=exists ? (index===p.index?'Selected':'Saved offline') : 'Import audio';
    button.disabled=!exists; button.append(name,status);
    button.onclick=()=>choose(index,true);
    li.className=index===p.index?'current':''; li.append(button); return li;
  }));
  const missing=queue.filter(c=>!records.has(Library.key(c.book,c.chapter)));
  $('play').disabled=!queue.length || missing.length>0;
  $('previous').disabled=p.index===0 || !queue.length;
  $('next').disabled=p.index>=queue.length-1;
  const current=queue[p.index];
  $('now').textContent=current ? `${current.book} ${current.chapter}` : 'Ready when you are.';
  $('message').textContent=missing.length ? `${missing.length} recording${missing.length===1?'':'s'} needed. Import them below. Available chapters can be played individually.` : '';
  $('play').textContent=audio.paused ? (playlistActive ? 'Play playlist' : 'Play my reading') : playbackLabel('Pause');
  $('repeat').value=repeatMode(); $('speed').value=String(state.speed); $('start').value=state.start;
  audio.playbackRate=state.speed; applyLoop();
}
function updatePlaylist(items) {
  capturePosition();
  const p=position(), current=queue[p.index];
  const index=items.indexOf(current);
  unload();
  state.playlist=items;
  state.playlistPosition={index:Math.max(0,index),seconds:index<0 ? 0 : p.seconds};
  $('clearPlaylist').disabled=!items.length;
  save(); render();
}
function renderChapterPicker() {
  const book=$('playlistBook').value;
  const count=Plan.canon.find(([name])=>name===book)[1];
  const list=$('playlistChapters');
  list.setAttribute('aria-label',`${book} chapters`);
  list.scrollTop=0;
  const buttons=Array.from({length:count},(_,index)=>{
    const chapter=index+1, button=document.createElement('button');
    const matches=c=>c.book===book && c.chapter===chapter;
    button.textContent=String(chapter);
    button.setAttribute('aria-label',`${book} ${chapter}`);
    button.setAttribute('aria-pressed',String(state.playlist.some(matches)));
    button.onclick=()=>{
      const selected=state.playlist.some(matches);
      updatePlaylist(selected ? state.playlist.filter(c=>!matches(c)) : [...state.playlist,{book,chapter}]);
      button.setAttribute('aria-pressed',String(!selected));
    };
    return button;
  });
  list.replaceChildren(...buttons);
}
function selectTestament(isNew) {
  const books=isNew ? Plan.canon.slice(firstNewTestamentBook) : Plan.canon.slice(0,firstNewTestamentBook);
  $('oldTestament').setAttribute('aria-pressed',String(!isNew));
  $('newTestament').setAttribute('aria-pressed',String(isNew));
  const bookSelect=$('playlistBook');
  bookSelect.replaceChildren(...books.map(([book])=>{
    const option=document.createElement('option');
    option.value=option.textContent=book;
    return option;
  }));
  bookSelect.value=books[0][0];
  renderChapterPicker();
}
async function pageChanged() {
  const open=window.location.hash==='#playlist';
  if(!state || open===playlistActive) return;
  capturePosition(); unload();
  playlistActive=open;
  if(open){
    if(!$('playlistBook').value) selectTestament(false);
    $('clearPlaylist').disabled=!state.playlist.length;
  }
  syncCalendar(); save(); render();
  const item=queue[position().index];
  if(item && records.has(Library.key(item.book,item.chapter))) {
    try{await loadCurrent();}catch(error){report(error);}
  }
}
async function recordingData(id) {
  const record=await Library.get(db,'audio',id);
  const label=id.replace('/', ' ');
  if(!record?.blob) throw Error(`${label} is not saved. Import it to continue.`);
  const data=await record.blob.arrayBuffer();
  if(!data.byteLength || (Number.isFinite(record.size) && data.byteLength!==record.size)) {
    throw Error(`${label} was only partly saved. Import it again to repair it.`);
  }
  return {data,type:record.type || record.blob.type || 'audio/mpeg'};
}
async function joinReading(token) {
  const chapters=[], parts=[];
  let seconds=0, bytes=0, format;
  // Keep the compressed audio bounded, including for long custom readings.
  for(let index=0;index<queue.length;index++){
    const item=queue[index], id=Library.key(item.book,item.chapter), record=records.get(id);
    if(!record || !/\.mp3$/i.test(record.name) || bytes+record.size>maxJoinedBytes) return null;
    const {data}=await recordingData(id);
    if(token!==generation) return null;
    bytes+=data.byteLength;
    if(bytes>maxJoinedBytes) return null;
    const frames=MP3.frames(data);
    if(!frames || (format && frames.format!==format)) return null;
    format=frames.format;
    chapters.push({id,start:seconds});
    parts.push(frames.data);
    seconds+=frames.seconds;
  }
  const url=URL.createObjectURL(new Blob(parts,{type:'audio/mpeg'}));
  return {url,chapters,duration:seconds};
}
function updateMediaMetadata() {
  const item=queue[position().index];
  if(item && 'mediaSession' in navigator && typeof MediaMetadata!=='undefined') {
    navigator.mediaSession.metadata=new MediaMetadata({title:`${item.book} ${item.chapter}`,artist:config.edition || config.title,album:track().label});
  }
}
function applyLoop() {
  audio.loop=joined ? repeatMode()==='reading' : repeatMode()==='chapter';
}
function capturePosition() {
  if(!loadedKey || resumeAt || !Number.isFinite(audio.currentTime)) return;
  const p=position();
  let start=0;
  if(joined){
    const index=Math.max(0,joined.chapters.findLastIndex(chapter=>audio.currentTime>=chapter.start));
    if(index!==p.index){
      p.index=index;
      loadedKey=joined.chapters[index].id;
      render(); updateMediaMetadata();
    }
    start=joined.chapters[index].start;
  }
  p.seconds=Math.max(0,audio.currentTime-start);
}
async function urlFor(item, token=generation) {
  const id=Library.key(item.book,item.chapter);
  if(urls.has(id)) return urls.get(id);
  if(!pending.has(id)) {
    const promise=(async()=>{
      // Use a memory-backed copy for Safari playback.
      const {data,type}=await recordingData(id);
      if(token!==generation) return null;
      const url=URL.createObjectURL(new Blob([data],{type})); urls.set(id,url); return url;
    })();
    pending.set(id,promise);
  }
  const promise=pending.get(id);
  try{return await promise;}finally{if(pending.get(id)===promise) pending.delete(id);}
}
function releaseOldURLs() {
  const p=position(), keep=new Set(queue.slice(p.index,p.index+2).map(c=>Library.key(c.book,c.chapter)));
  for(const [id,url] of urls) if(!keep.has(id)){URL.revokeObjectURL(url); urls.delete(id);}
}
function loadCurrent(single=false) {
  if(currentLoad && currentLoad.token===generation) return currentLoad.promise;
  const token=generation, promise=loadCurrentOnce(single);
  currentLoad={token,promise};
  promise.finally(()=>{if(currentLoad?.promise===promise)currentLoad=null;}).catch(()=>{});
  return promise;
}
async function loadCurrentOnce(single) {
  const item=queue[position().index]; if(!item) return false;
  const id=Library.key(item.book,item.chapter);
  if(loadedKey===id) return true;
  const token=generation;
  let reading;
  if(!single && repeatMode()!=='chapter' && queue.length>1){
    reading=await joinReading(token).catch(()=>null);
    if(token!==generation){
      if(reading) URL.revokeObjectURL(reading.url);
      return false;
    }
    if(reading && repeatMode()==='chapter'){
      URL.revokeObjectURL(reading.url);
      reading=null;
    }
  }
  const url=reading?.url || await urlFor(item,token);
  if(!url || token!==generation) return false;
  joined=reading || null;
  resumeAt=position().seconds+(joined?.chapters[position().index].start || 0);
  audio.src=url; audio.load(); loadedKey=id; needsReload=false;
  applyLoop(); updateMediaMetadata();
  if(joined){
    for(const cached of urls.values()) URL.revokeObjectURL(cached);
    urls.clear();
  } else releaseOldURLs();
  const next=queue[position().index+1];
  if(!joined && next && records.has(Library.key(next.book,next.chapter))) urlFor(next,token).catch(()=>{});
  return true;
}
async function play(single=false) {
  try {
    syncCalendar(); render();
    if(needsReload){
      unload();
      single=true;
    }
    retryAvailable=true;
    if(!loadedKey && !await loadCurrent(single)) return;
    await audio.play();
  } catch(error) { report(Error(`Playback paused. Tap the audio player’s Play button to continue. ${error.message}`)); }
}
async function choose(index, start=false, single=false) {
  if(joined && repeatMode()!=='chapter'){
    const chapter=joined.chapters[index];
    if(audio.readyState>=1) audio.currentTime=chapter.start;
    else resumeAt=chapter.start;
    Object.assign(position(),{index,seconds:0});
    loadedKey=chapter.id; save(); render(); updateMediaMetadata();
    if(start) await play();
    return;
  }
  capturePosition();
  audio.pause(); generation++; pending.clear(); currentLoad=null; loadedKey='';
  Object.assign(position(),{index,seconds:0}); save(); render();
  try { if(start) await play(single); else await loadCurrent(single); } catch(error){report(error);}
}
async function recoverPlayback() {
  if(recovering || !loadedKey) return;
  clearTimeout(stallTimer);
  capturePosition(); save();
  if(!wantsPlayback || !retryAvailable){
    needsReload=true;
    wantsPlayback=false; audio.pause();
    report(Error('Playback stopped. Tap Resume to continue from your saved position.'));
    return;
  }
  retryAvailable=false; recovering=true;
  unload();
  const token=generation;
  try {
    if(await loadCurrent(true) && token===generation) await audio.play();
  } catch(error){
    if(token===generation){
      needsReload=true;
      report(Error(`Playback stopped. Tap Resume to continue. ${error.message}`));
    }
  } finally {recovering=false;}
}
async function switchTrack(id) {
  if(id===state.track) return;
  capturePosition();
  unload(); state.track=id; syncCalendar(); save(); render();
  try{await loadCurrent();}catch(error){report(error);}
}
async function refreshLibrary(collapse=false) {
  const list=await Library.list(db); records=new Map(list.map(r=>[r.id,r]));
  const bytes=list.reduce((n,r)=>n+r.size,0);
  $('libraryStatus').textContent=`${list.length} chapters saved offline · ${(bytes/1024/1024).toFixed(1)} MB`;
  if(collapse && list.length) $('libraryPanel').open=false;
  await storageStatus(); render();
  const item=queue[position().index];
  if(item && records.has(Library.key(item.book,item.chapter))) await loadCurrent();
}
async function storageStatus() {
  const estimate=await navigator.storage?.estimate?.();
  const persistent=await navigator.storage?.persisted?.();
  $('storageStatus').textContent=`${persistent?'Persistent storage granted.':'Storage is managed by your browser.'}${estimate?.quota ? ` Site usage: ${((estimate.usage || 0)/1024/1024).toFixed(1)} MB of approximately ${(estimate.quota/1024/1024).toFixed(0)} MB allowed.`:''}`;
}
async function importRecordings(files) {
  if(!db || !files.length) return;
  $('files').disabled=$('folder').disabled=$('configFile').disabled=true;
  $('importProgress').hidden=false;
  $('importDetails').textContent='';
  $('importStatus').textContent='Importing locally. Keep this app open until finished.';
  try {
    const result=await Library.importFiles(db,files,config,p=>{
      $('importProgress').max=Math.max(1,p.total); $('importProgress').value=p.processed;
      $('importStatus').textContent=`${p.processed}/${p.total} checked · ${p.added} saved · ${p.existing} already present`;
    });
    $('importStatus').textContent=`${result.added} recordings saved. ${result.existing} already present. ${result.skipped.length} import notices.`;
    $('importDetails').textContent=result.skipped.join('\n') || 'All selected recordings were recognized.';
    await navigator.storage?.persist?.();
  } catch(error) {
    $('importStatus').textContent=`Import stopped: ${error.message}. ${error.imported || 0} new recordings saved before stopping. Free space if needed, then select the files again; saved chapters will be skipped.`;
  } finally {
    $('files').disabled=$('folder').disabled=$('configFile').disabled=false;
    $('files').value=$('folder').value=''; $('importProgress').hidden=true;
    try{await refreshLibrary();}catch(error){report(error);}
  }
}
async function setupOffline() {
  if(!('serviceWorker' in navigator) || !window.isSecureContext) {
    $('offlineStatus').textContent='Offline installation needs HTTPS (or localhost on the Mac). A file opened directly from Files cannot install this app.'; return;
  }
  try {
    await navigator.serviceWorker.register('./sw.js');
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Offline setup timed out')),15000);
      navigator.serviceWorker.ready.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
    });
    $('offlineStatus').textContent='App saved for offline use. Add to Home Screen in Safari, then open that icon and import recordings there.';
  } catch(error){$('offlineStatus').textContent=`Offline app setup failed: ${error.message}. Keep the connection open and reload to retry.`;}
}
audio.addEventListener('loadedmetadata',()=>{
  if(resumeAt && Number.isFinite(audio.duration)) audio.currentTime=Math.min(resumeAt,Math.max(0,audio.duration-0.25));
  resumeAt=0; audio.playbackRate=state.speed;
});
audio.addEventListener('timeupdate',()=>{
  if(!loadedKey) return;
  capturePosition();
  if(Date.now()-lastSave>2000){save();lastSave=Date.now();}
});
audio.addEventListener('play',()=>{
  wantsPlayback=true;
  $('play').textContent=playbackLabel('Pause');
  if('mediaSession' in navigator) navigator.mediaSession.playbackState='playing';
});
audio.addEventListener('pause',()=>{
  if(!audio.paused) return;
  $('play').textContent=playbackLabel('Resume');
  if(!audio.error && !audio.ended) wantsPlayback=false;
  clearTimeout(stallTimer);
  capturePosition();
  save(); if('mediaSession' in navigator) navigator.mediaSession.playbackState='paused';
});
audio.addEventListener('error',recoverPlayback);
function checkStall() {
  if(audio.paused) return;
  clearTimeout(stallTimer);
  const token=generation, time=audio.currentTime;
  stallTimer=setTimeout(()=>{
    if(token===generation && !audio.paused && !audio.seeking && audio.currentTime===time) recoverPlayback();
  },5000);
}
audio.addEventListener('waiting',checkStall);
audio.addEventListener('stalled',checkStall);
audio.addEventListener('playing',()=>clearTimeout(stallTimer));
audio.addEventListener('ended',async()=>{
  try {
    if(!loadedKey) return;
    clearTimeout(stallTimer);
    if(joined && audio.currentTime+0.5<joined.duration){
      await recoverPlayback();
      return;
    }
    if(joined) capturePosition();
    const p=position();
    if(repeatMode()==='chapter'){audio.currentTime=0; await play();return;}
    if(p.index<queue.length-1){await choose(p.index+1,true,true);return;}
    if(repeatMode()==='reading'){await choose(0,true);return;}
    if(playlistActive){
      unload(); p.index=0; p.seconds=0; save(); render();
      $('message').textContent='Playlist complete.';
      return;
    }
    if(track().advance==='completion' && track().type!=='monthly') p.day++;
    p.index=0;p.seconds=0;
    const next=config.tracks[config.tracks.findIndex(t=>t.id===state.track)+1];
    unload(); save(); render();
    if(config.autoAdvanceTracks && next){await switchTrack(next.id); if(!$('play').disabled) await play();}
    else $('message').textContent='Reading complete. Ready whenever you are.';
  } catch(error){report(error);}
});
function pausePlayback() {
  wantsPlayback=false;
  if(recovering && !audio.src) unload();
  audio.pause();
}
$('play').onclick=()=>audio.paused?play():pausePlayback();
$('oldTestament').onclick=()=>selectTestament(false);
$('newTestament').onclick=()=>selectTestament(true);
$('playlistBook').onchange=renderChapterPicker;
$('clearPlaylist').onclick=()=>{updatePlaylist([]); renderChapterPicker();};
$('previous').onclick=()=>{if(position().index>0) choose(position().index-1,true);};
$('next').onclick=()=>{if(position().index<queue.length-1) choose(position().index+1,true);};
$('speed').onchange=()=>{state.speed=Number($('speed').value); audio.playbackRate=state.speed;save();};
$('repeat').onchange=async()=>{
  capturePosition();
  const wasPlaying=!audio.paused;
  state[playlistActive ? 'playlistRepeat' : 'repeat']=$('repeat').value;
  applyLoop(); save();
  if(joined && repeatMode()==='chapter'){
    unload();
    if(wasPlaying) await play();
    else try{await loadCurrent();}catch(error){report(error);}
  }
};
$('files').onchange=()=>importRecordings(Array.from($('files').files));
$('folder').onchange=()=>importRecordings(Array.from($('folder').files));
$('persist').onclick=async()=>{
  try {const granted=await navigator.storage?.persist?.(); await storageStatus(); if(!granted) $('storageStatus').textContent+=' Keep the originals; persistent storage was not granted.';}
  catch(error){report(error);}
};
$('applyStart').onclick=async()=>{
  const start=$('start').value;
  if(!start || start>Plan.dateKey()){ $('configStatus').textContent='Choose today or an earlier date.';return;}
  unload(); state.start=start; state.positions={}; syncCalendar(); await save();render();
  $('configStatus').textContent='Start date saved. Reading positions reset.';
};
$('exportConfig').onclick=()=>{
  const url=URL.createObjectURL(new Blob([JSON.stringify({...config,startDate:state.start},null,2)],{type:'application/json'}));
  const link=document.createElement('a');link.href=url;link.download='bible-config.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
};
$('configFile').onchange=async()=>{
  try {
    const file=$('configFile').files[0];if(!file)return;
    if(file.size>2*1024*1024)throw Error('Config must be smaller than 2 MB.');
    const next=Library.validateConfig(JSON.parse(await file.text()));
    if(!confirm('Use this config and reset reading positions? Your recordings stay saved.'))return;
    await saving;
    await Library.put(db,'settings',next,'config');
    const {playlist,playlistPosition,playlistRepeat}=state;
    unload();config=next;state={...freshState(),playlist,playlistPosition,playlistRepeat};syncCalendar();await save();render();
    $('configStatus').textContent='Config saved. Recordings remain on this phone.';
  }catch(error){$('configStatus').textContent=`Config not imported: ${error.message}`;}
  finally{$('configFile').value='';}
};
window.addEventListener('pagehide',()=>{capturePosition();save();});
window.addEventListener('hashchange',pageChanged);
document.addEventListener('visibilitychange',()=>{
  if(!state)return;
  if(document.hidden){capturePosition();save();}
  else if(audio.paused){syncCalendar();render();}
});
if('mediaSession' in navigator) for(const [action,handler] of Object.entries({play:()=>play(),pause:pausePlayback,previoustrack:()=>$('previous').click(),nexttrack:()=>$('next').click(),seekbackward:()=>{audio.currentTime=Math.max(0,audio.currentTime-15);},seekforward:()=>{if(Number.isFinite(audio.duration))audio.currentTime=Math.min(audio.duration,audio.currentTime+15);}})) {
  try{navigator.mediaSession.setActionHandler(action,handler);}catch(_){}
}
async function init() {
  try {
    db=await Library.openDB();
    const savedConfig=await Library.get(db,'settings','config');
    config=Library.validateConfig(savedConfig || await (await fetch('./config.json')).json());
    state=freshState();
    const saved=await Library.get(db,'settings','progress');
    if(saved && config.tracks.some(t=>t.id===saved.track) && /^\d{4}-\d{2}-\d{2}$/.test(saved.start) && Number.isFinite(Date.parse(saved.start))) {
      state={...state,...saved,positions:{}};
      for(const t of config.tracks){
        const p=saved.positions?.[t.id];
        if(p && Number.isInteger(p.day) && p.day>=0 && Number.isInteger(p.index) && p.index>=0 && Number.isFinite(p.seconds) && p.seconds>=0) state.positions[t.id]=p;
      }
    }
    if(![0.75,1,1.25,1.5].includes(state.speed))state.speed=1;
    if(!['off','chapter','reading'].includes(state.repeat))state.repeat='off';
    const seen=new Set();
    state.playlist=(Array.isArray(saved?.playlist) ? saved.playlist : []).filter(item=>{
      if(!Library.validChapter(item?.book,item?.chapter)) return false;
      const id=Library.key(item.book,item.chapter);
      if(seen.has(id)) return false;
      seen.add(id); return true;
    });
    const p=saved?.playlistPosition;
    state.playlistPosition=p && Number.isInteger(p.index) && p.index>=0 && p.index<state.playlist.length && Number.isFinite(p.seconds) && p.seconds>=0 ? p : {index:0,seconds:0};
    state.playlistRepeat=['chapter','reading'].includes(saved?.playlistRepeat) ? saved.playlistRepeat : 'off';
    await pageChanged();
    syncCalendar(); await save(); await refreshLibrary(true);
    await setupOffline();
    // Prepare the current and following chapters before the user taps Play.
    if(queue[position().index] && records.has(Library.key(queue[position().index].book,queue[position().index].chapter))) await loadCurrent();
  }catch(error){report(error);$('offlineStatus').textContent='Setup incomplete. Open the app in a normal Safari window and retry.';}
}
init();
