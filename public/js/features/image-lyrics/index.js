(() => {
const panel=document.getElementById('panel-image'); if(!panel)return;
const $=id=>document.getElementById(id), tabsEl=$('image-lyrics-tabs'), blocksEl=$('image-lyrics-blocks');
const add=$('image-lyrics-add-tab'), sendBtn=$('image-lyrics-send'), preview=$('image-lyrics-preview-image');
const exportButton=$('image-lyrics-export'), importButton=$('image-lyrics-import-trigger'), importInput=$('image-lyrics-import-file');
const shortcutsButton=$('image-lyrics-shortcuts-help-btn'), shortcutsDialog=$('image-lyrics-shortcuts-dialog');
const shortcutsClose=$('image-lyrics-shortcuts-dialog-close'), shortcutsBackdrop=$('image-lyrics-shortcuts-dialog-backdrop');
const empty=$('image-lyrics-preview-empty'), stage=$('image-lyrics-preview-stage'), prefix='eclyrics-image-prompter-';
const tauriBridge=window.eclyricsTauriBridge, nativeOutput=Boolean(tauriBridge?.isTauri);
const ids={play:'image-lyrics-play',prev:'image-lyrics-prev',next:'image-lyrics-next',up:'image-lyrics-scroll-up',down:'image-lyrics-scroll-down',top:'image-lyrics-scroll-top',speed:'image-lyrics-speed'};
const controls=Object.fromEntries(Object.entries(ids).map(([key,id])=>[key,$(id)]));
const shareButton=sendBtn, shareDialog=$('image-prompt-share-dialog');
const shareElements={
    close:$('image-prompt-share-close'),backdrop:$('image-prompt-share-backdrop'),
    copy:$('image-prompt-share-copy'),revoke:$('image-prompt-share-revoke'),link:$('image-prompt-share-link'),status:$('image-prompt-share-status'),
    externalSelected:$('image-broadcast-select-display'),ndiSelected:$('image-broadcast-select-ndi'),linkSelected:$('image-broadcast-select-link'),apply:$('image-broadcast-apply'),ndiStop:$('image-broadcast-ndi-stop'),
    monitorWrap:$('image-broadcast-monitor-wrap'),monitor:$('image-broadcast-monitor'),
    ndiCard:$('image-broadcast-ndi-card'),ndiName:$('image-broadcast-ndi-name'),ndiStatus:$('image-broadcast-ndi-status'),ndiRuntimeLink:$('image-broadcast-ndi-runtime')
};
const MAX_SHARED_IMAGE_BYTES=64*1024*1024;
const IMAGE_STAGE_WIDTH=1920, IMAGE_STAGE_HEIGHT=1080, IMAGE_MAX_SPEED=6.5;
const RASTER_MIME_TYPES=new Set(['image/avif','image/bmp','image/gif','image/jpeg','image/png','image/webp']);
let tabs=[], tabId=0, active=0, selected=0, popup=null, ready=false, paused=true, speed=.5, scrollTop=0;
let imageShareSignedIn=false, imageShareQueue=Promise.resolve(), imageShareGeneration=0, imageShareRevision=Date.now();
let imageShareToken='', imageShareBlob=null, imageShareAssetId='', imageShareLastState=null, imageShareLastSentAt=0;
let imageShareTick=0, imageShareSampledAt=0, imageShareSeekVersion=0;
let imageNdiActive=false,imageNdiSessionId=null,imageNdiFrameExporter=null,imageNdiFrameReady=false,imageNdiScrollFrame=0,imageNdiScrollAt=null,imageExternalActive=false,imageChooserStateTimer=0;
const ndiDiagnosticsControls=nativeOutput&&tauriBridge.isWindows?tauriBridge.mountNdiDiagnosticsControls('image',shareElements.ndiCard,()=>({active:imageNdiActive,sessionId:imageNdiSessionId})):null;
let pendingImageArrow='', pendingImageArrowAt=0;
function matchImageArrow(code,repeat=false){if(repeat)return false;if(code!=='ArrowLeft'&&code!=='ArrowRight'){pendingImageArrow='';pendingImageArrowAt=0;return false}const now=Date.now(),matched=pendingImageArrow===code&&now-pendingImageArrowAt<=400;pendingImageArrow=matched?'':code;pendingImageArrowAt=matched?0:now;return matched}
function resetImageArrow(){pendingImageArrow='';pendingImageArrowAt=0}
const tab=()=>tabs.find(t=>t.id===active), block=()=>tab()?.blocks[selected];
const lineup=()=>tab()?.blocks.flatMap((b,i)=>b.file?[{name:b.file.name,type:b.file.type,blob:b.file,blockIndex:i}]:[])||[];
function status(text,error=false){let e=$('image-lyrics-status');if(!text&&!e)return;if(!e){e=document.createElement('p');e.id='image-lyrics-status';e.className='image-lyrics-hint image-lyrics-status';e.setAttribute('role','status');e.setAttribute('aria-live','polite');document.querySelector('.image-lyrics-toolbar-meta')?.append(e)}e.textContent=text;e.classList.toggle('is-error',error)}
function promptSharing(){return window.eclyricsPromptSharing}
function shareStatus(text,error=false){if(!shareElements.status)return;shareElements.status.textContent=text;shareElements.status.setAttribute('aria-live',error?'assertive':'polite');shareElements.status.classList.toggle('is-error',error);shareElements.status.style.color=error?'var(--danger, #e11d48)':''}
function imageShareError(text){shareStatus(text,true);status(text,true)}
function liveImageNdiStatus(output){const width=output?.width,height=output?.height,resolution=Number.isInteger(width)&&width>0&&Number.isInteger(height)&&height>0?` at ${width} × ${height}`:'';return `NDI feed is live${resolution}. Select it in vMix or another NDI receiver.`}
function updateBroadcastControls(){
    const desktop=Boolean(nativeOutput);
    const supported=Boolean(desktop&&tauriBridge.isWindows);
    if(shareElements.ndiCard)shareElements.ndiCard.hidden=!supported;
    if(shareElements.monitorWrap)shareElements.monitorWrap.hidden=!desktop;
    ndiDiagnosticsControls?.refresh();
    if(!supported){refreshImageOutputChoices();return}
    if(shareElements.ndiStop)shareElements.ndiStop.hidden=!imageNdiActive;
    if(!imageNdiActive&&!shareElements.ndiStatus.textContent){shareElements.ndiStatus.textContent='Ready to send this prompt to an NDI receiver.';shareElements.ndiStatus.classList.remove('is-error')}
    refreshImageOutputChoices();
}
async function loadOutputMonitors(){
    if(!nativeOutput||!shareElements.monitor)return;
    const currentValue=shareElements.monitor.value;
    try{
        const monitors=await tauriBridge.listOutputMonitors();
        shareElements.monitor.replaceChildren(...monitors.map((monitor,index)=>{const option=document.createElement('option');option.value=String(index);option.textContent=`${monitor.name||`Display ${index+1}`} (${monitor.size.width} × ${monitor.size.height})`;return option}));
        if(!monitors.length){const option=document.createElement('option');option.value='';option.textContent='No displays found';shareElements.monitor.append(option)}
        else if(monitors.some((_,index)=>String(index)===currentValue))shareElements.monitor.value=currentValue;
    }catch{shareElements.monitor.replaceChildren();const option=document.createElement('option');option.value='';option.textContent='Could not list displays';shareElements.monitor.append(option)}
}
async function openImageExternalDisplay(){
    open();
    if(nativeOutput&&shareElements.monitor?.value){
        const monitorIndex=Number(shareElements.monitor.value);
        if(!Number.isInteger(monitorIndex))throw new Error('Choose an available display.');
        await new Promise(resolve=>setTimeout(resolve,180));
        await tauriBridge.moveOutputToMonitor('image',monitorIndex);
        await tauriBridge.focusControlWindow();
    }
    imageExternalActive=true;
}
async function startImageNdiOutput(){
    if(imageNdiActive)return;
    if(!nativeOutput||!tauriBridge.isWindows)throw new Error('NDI is available in the Windows app.');
    try{
        const items=lineup();
        if(!items.length)throw new Error('Add an image to the active lineup before starting an NDI feed.');
        if(!items.some(item=>item.blockIndex===selected)){selected=items[0].blockIndex;scrollTop=0;updatePreview()}
        if(preview.hidden)throw new Error('Choose an image that can be previewed before starting an NDI feed.');
        if(!preview.complete)await new Promise((resolve,reject)=>{preview.addEventListener('load',resolve,{once:true});preview.addEventListener('error',()=>reject(new Error('The selected image could not be loaded for NDI.')),{once:true})});
        else if(typeof preview.decode==='function')await preview.decode();
        const exporterApi=window.eclyricsNdiFrameExporter;
        if(!stage||!exporterApi?.create)throw new Error('The Image preview is not ready for NDI.');
        shareElements.ndiStatus.textContent='Starting NDI feed…';
        const output=await tauriBridge.startNdiOutput('image',shareElements.ndiName?.value.trim()||'EC Lyrics - Image','controller');
        imageNdiActive=true;imageNdiSessionId=output.sessionId;imageNdiFrameReady=false;
        if(!tauriBridge.prepareNdiFrameSession?.('image',output.sessionId))throw new Error('The Image NDI frame session could not be prepared.');
        imageNdiFrameExporter=exporterApi.create({kind:'image',stage,onError:error=>{
            if(imageNdiSessionId!==output.sessionId)return;
            const message=error?.message||'EC Lyrics could not render the Image preview for NDI.';
            void stopImageNdiOutput(message);
        }});
        imageNdiFrameExporter.start(async(pixels,dimensions)=>{
            if(imageNdiSessionId!==output.sessionId)return;
            const result=await tauriBridge.pushNdiFrame('image',output.sessionId,pixels,dimensions);
            if(result==='sent'&&!imageNdiFrameReady){imageNdiFrameReady=true;shareElements.ndiStatus.textContent=liveImageNdiStatus(output);shareElements.ndiStatus.classList.remove('is-error')}
            else if(result!=='sent'&&result!=='droppedBusy')throw new Error('The Image preview frame was not accepted by NDI.');
        },{fps:30});
        await tauriBridge.focusControlWindow();updateBroadcastControls();
        if(!isImagePromptOpen()&&!paused)startImageNdiPreviewScroll();
    }catch(error){if(imageNdiActive)await stopImageNdiOutput();shareElements.ndiStatus.textContent=typeof error==='string'?error:error?.message||'Could not start the NDI feed.';shareElements.ndiStatus.classList.add('is-error');throw error}
}
async function stopImageNdiOutput(errorMessage=''){
    if(!imageNdiActive)return;
    const sessionId=imageNdiSessionId,exporter=imageNdiFrameExporter;
    imageNdiFrameExporter=null;imageNdiFrameReady=false;stopImageNdiPreviewScroll();
    await exporter?.stopAndWait?.().catch(()=>{});await exporter?.destroy?.();
    if(sessionId)tauriBridge.releaseNdiFrameBuffer?.('image',sessionId);
    imageNdiActive=false;imageNdiSessionId=null;
    await tauriBridge.stopNdiOutput('image');
    shareElements.ndiStatus.textContent=errorMessage||'NDI feed stopped.';shareElements.ndiStatus.classList.toggle('is-error',Boolean(errorMessage));updateBroadcastControls();
}
async function applyImageBroadcastOutputs(){
    if(!shareElements.externalSelected.checked&&!shareElements.ndiSelected.checked&&!shareElements.linkSelected.checked){shareStatus('Choose at least one output.');return}
    shareElements.apply.disabled=true;shareStatus('Starting selected outputs…');
    try{
        if(shareElements.externalSelected.checked&&!imageExternalActive)await openImageExternalDisplay();
        if(shareElements.ndiSelected.checked&&!imageNdiActive)await startImageNdiOutput();
        if(shareElements.linkSelected.checked&&!promptSharing()?.getShareState?.('image')?.ready){
            if(!imageShareSnapshot().blob)throw new Error('Choose an image before creating a Broadcast link.');
            await createImageShare();
            if(!promptSharing()?.getShareState?.('image')?.ready)throw new Error('Could not create the Image Broadcast link. Try again.');
        }
        closeImageShareDialog();
    }catch(error){shareStatus(typeof error==='string'?error:error?.message||'Could not start the selected outputs. Try again.',true)}
    finally{shareElements.apply.disabled=false;updateImageShareControls()}
}
window.addEventListener('eclyrics-ndi-output-closed',async event=>{
    const detail=event.detail;
    if(detail?.kind!=='image'||!imageNdiSessionId||detail.sessionId!==imageNdiSessionId)return;
    const exporter=imageNdiFrameExporter;imageNdiFrameExporter=null;imageNdiFrameReady=false;stopImageNdiPreviewScroll();
    await exporter?.stopAndWait?.().catch(()=>{});await exporter?.destroy?.();tauriBridge.releaseNdiFrameBuffer?.('image',detail.sessionId);
    imageNdiActive=false;imageNdiSessionId=null;
    shareElements.ndiStatus.textContent=detail.message||'NDI feed stopped.';shareElements.ndiStatus.classList.toggle('is-error',Boolean(detail.message));updateBroadcastControls();
});
function currentImageItem(){return lineup().find(item=>item.blockIndex===selected)||null}
function imageShareSnapshot(){
    const item=currentImageItem(),index=Math.max(0,lineup().findIndex(entry=>entry.blockIndex===selected));
    return {blob:item?.blob||null,mimeType:item?sharedRasterMime(item.type,item.name):'',currentIndex:index,sampledAt:imageShareSampledAt||Date.now(),seekVersion:imageShareSeekVersion,scrollTop:Number.isFinite(scrollTop)?Math.max(0,scrollTop):0,speed:Number.isFinite(speed)?Math.min(6.5,Math.max(.1,speed)):.5,playing:!paused};
}
function sharedRasterMime(type,name=''){
    const value=String(type||'').split(';',1)[0].trim().toLowerCase();
    if(value)return RASTER_MIME_TYPES.has(value)?value:'';
    const extension=String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    return ({avif:'image/avif',bmp:'image/bmp',gif:'image/gif',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp'})[extension]||'';
}
function shareImageState(){
    const api=promptSharing(),remote=api?.getShareState?.('image');
    return api&&remote?{api,remote}:null;
}
function updateImageShareControls(){
    if(!shareButton)return;
    shareButton.disabled=!imageShareSignedIn;
    if(!shareDialog)return;
    const sharing=shareImageState(),remote=sharing?.remote||{};
    const activeImage=remote.ready&&remote.activeKind==='image';
    if(!remote.shareToken&&imageShareToken){imageShareToken='';imageShareBlob=null;imageShareAssetId='';imageShareLastState=null}
    shareElements.copy.hidden=!activeImage;
    shareElements.revoke.hidden=!activeImage;
    shareElements.link.hidden=!activeImage;
    const link=activeImage?sharing.api.createShareUrl('share-image-prompter.html'):'';
    if(shareElements.link.value!==link)shareElements.link.value=link;
    if(shareElements.apply)shareElements.apply.disabled=!imageShareSignedIn;
    updateBroadcastControls();
}
function openImageShareDialog(){
    if(!shareDialog)return;
    shareDialog.hidden=false;
    if(!imageChooserStateTimer)imageChooserStateTimer=window.setInterval(refreshImageOutputChoices,500);
    void loadOutputMonitors();
    updateBroadcastControls();
    const remote=shareImageState()?.remote;
    updateImageShareControls();
    imageExternalActive=Boolean(popup&&!popup.closed&&imageExternalActive);
    refreshImageOutputChoices();
    shareElements.apply.disabled=!imageShareSignedIn;
    if(remote?.activeKind&&remote.activeKind!=='image')shareStatus('Revoke the active Broadcast link before creating another one.');
    else if(remote?.ready)shareStatus('Keep EC Lyrics open while people are viewing.');
    else if(remote?.creating)shareStatus('Creating Broadcast link…');
    else if(!currentImageItem()?.blob)shareStatus('Choose an image before creating a Broadcast link.');
    else shareStatus('');
}
function closeImageShareDialog(){shareDialog.hidden=true;if(imageChooserStateTimer){window.clearInterval(imageChooserStateTimer);imageChooserStateTimer=0}shareButton?.focus()}
function isImagePromptOpen(){return nativeOutput?tauriBridge.isImageOutputOpen():Boolean(popup&&!popup.closed)}
function refreshImageOutputChoices(){
    if(!shareDialog||shareDialog.hidden)return;
    if(imageExternalActive&&!isImagePromptOpen())imageExternalActive=false;
    setImageOutputChoice(shareElements.externalSelected,imageExternalActive);
    setImageOutputChoice(shareElements.ndiSelected,imageNdiActive);
    const remote=shareImageState()?.remote;
    setImageOutputChoice(shareElements.linkSelected,Boolean(remote?.ready&&remote.activeKind==='image'));
}
function setImageOutputChoice(input,active){
    if(active){input.checked=true;input.disabled=true}
    else if(input.disabled){input.checked=false;input.disabled=false}
    input.nextElementSibling.textContent=active?'On':'Add'
}
function publishImageSnapshot(snapshot,allowPendingShare=false,force=false,propagateError=false){
    const sharing=shareImageState();
    if(!sharing?.remote.shareToken||(!allowPendingShare&&sharing.remote.activeKind!=='image'))return Promise.resolve();
    const key=snapshot.blob;
    const previous=imageShareLastState;
    if(!force&&previous&&previous.blob===key&&previous.currentIndex===snapshot.currentIndex&&previous.speed===snapshot.speed&&previous.playing===snapshot.playing&&previous.seekVersion===snapshot.seekVersion&&(snapshot.playing||previous.scrollTop===snapshot.scrollTop))return Promise.resolve();
    const generation=++imageShareGeneration,token=sharing.remote.shareToken;
    imageShareQueue=imageShareQueue.catch(()=>{}).then(async()=>{
        if(generation!==imageShareGeneration||sharing.api.getShareState('image').shareToken!==token)return;
        let assetId=imageShareAssetId;
        if(snapshot.blob){
            if(!snapshot.mimeType){const error=new Error('This image type cannot be sent in a Broadcast. Use a PNG, JPEG, WebP, GIF, BMP, or AVIF image.');if(propagateError)throw error;imageShareError(error.message);return}
            if(snapshot.blob.size>MAX_SHARED_IMAGE_BYTES){const error=new Error('This image is larger than the 64 MiB Broadcast limit. It still works in the local prompter.');if(propagateError)throw error;imageShareError(error.message);return}
            if(imageShareToken!==token||snapshot.blob!==imageShareBlob){
                const result=await sharing.api.uploadAsset(snapshot.blob,'media',snapshot.mimeType,'image');
                if(generation!==imageShareGeneration||sharing.api.getShareState('image').shareToken!==token)return;
                if(!/^[0-9a-f]{64}$/.test(result?.assetId||''))throw new Error('Could not add this image to the Broadcast.');
                imageShareToken=token;imageShareBlob=snapshot.blob;imageShareAssetId=result.assetId;assetId=result.assetId;
            }
        }
        if(generation!==imageShareGeneration||sharing.api.getShareState('image').shareToken!==token)return;
        if(!assetId){const error=new Error('Choose an image before creating a Broadcast link.');if(propagateError)throw error;imageShareError(error.message);return}
        imageShareRevision=Math.max(Date.now(),imageShareRevision+1);
        const state={kind:'image',mediaAssetId:assetId,blank:!snapshot.blob,currentIndex:snapshot.currentIndex,scrollTop:snapshot.scrollTop,speed:snapshot.speed,playing:snapshot.playing,sampledAt:snapshot.sampledAt,seekVersion:snapshot.seekVersion,revision:imageShareRevision};
        sharing.api.publishState(state);
        imageShareLastState={...snapshot};
        imageShareLastSentAt=Date.now();
        updateImageShareControls();
    }).catch(error=>{
        if(propagateError)throw error;
        if(sharing.api.getShareState('image').shareToken===token)imageShareError(error?.message||'Could not update the Image Broadcast.');
    });
    return imageShareQueue;
}
function queueImageSharePublish(force=false){
    updateImageShareControls();
    const sharing=shareImageState();
    if(!sharing?.remote.ready||sharing.remote.activeKind!=='image')return Promise.resolve();
    return publishImageSnapshot(imageShareSnapshot(),false,force);
}
async function createImageShare(){
    const api=promptSharing(),remote=api?.getShareState?.('image'),snapshot=imageShareSnapshot();
    if(!api||remote?.activeKind)return;
    if(!snapshot.blob)throw new Error('Choose an image before creating a Broadcast link.');
    if(!snapshot.mimeType)throw new Error('This image type cannot be added to the Broadcast. Use a PNG, JPEG, WebP, GIF, BMP, or AVIF image.');
    if(snapshot.blob.size>MAX_SHARED_IMAGE_BYTES)throw new Error('This image is larger than the 64 MiB Broadcast limit. It still works in the local prompter.');
    let token;
    shareStatus('Creating Broadcast link…');
    try{
        token=await api.ensureShare('image');
        await publishImageSnapshot(snapshot,true,true,true);
        const current=api.getShareState('image');
        if(current.shareToken!==token||!current.ready)throw new Error('Could not create the Image Broadcast link. Try again.');
        shareStatus('Broadcast link ready. Keep EC Lyrics open while people are viewing.');
        void queueImageSharePublish();
    }catch(error){
        if(token)api.revoke(token,'image');
        throw error;
    }
    updateImageShareControls();
}
async function copyImageShareLink(){
    try{await navigator.clipboard.writeText(shareElements.link.value);shareStatus('Image Broadcast link copied. Viewers do not need Google sign-in.')}
    catch{shareElements.link.focus();shareElements.link.select();shareStatus('Copy was blocked. Select and copy the link above.',true)}
}
function revokeImageShare(){
    const api=promptSharing(),remote=api?.getShareState?.('image');
    if(!remote?.connected||remote.activeKind!=='image'||!remote.shareToken)return;
    api.revoke(remote.shareToken,'image');
}
function revoke(b){if(b?.url)URL.revokeObjectURL(b.url)}
function startTabRename(t,li,label){
    const input=document.createElement('input');
    input.className='image-lyrics-tab-rename-input';input.value=t.name;input.setAttribute('aria-label','Rename '+t.name);
    input.onclick=e=>e.stopPropagation();
    let finished=false;
    const finish=save=>{
        if(finished)return;finished=true;
        if(save&&input.value.trim())t.name=input.value.trim();
        renderTabs();
    };
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();finish(true)}else if(e.key==='Escape'){e.preventDefault();finish(false)}};
    input.onblur=()=>finish(true);
    li.classList.add('is-renaming');label.hidden=true;li.append(input);input.focus();input.select();
}
function renderTabs(){
    tabsEl.replaceChildren();
    tabs.forEach(t=>{
        const li=document.createElement('li'),select=document.createElement('button'),label=document.createElement('span');
        li.className='image-lyrics-tab'+(t.id===active?' is-active':'');li.title=t.name;
        select.type='button';select.className='image-lyrics-tab-select';select.setAttribute('aria-label',t.name);select.setAttribute('aria-selected',String(t.id===active));
        label.className='image-lyrics-tab-label';label.textContent=t.name;select.append(label);li.append(select);
        select.onclick=()=>{active=t.id;selected=0;scrollTop=0;render();sync()};
        select.ondblclick=()=>startTabRename(t,li,label);
        const edit=document.createElement('button');edit.type='button';edit.className='image-lyrics-tab-edit';edit.title='Rename tab';edit.setAttribute('aria-label','Rename '+t.name);edit.innerHTML='<i class="fa-solid fa-pen" aria-hidden="true"></i>';
        edit.onclick=e=>{e.stopPropagation();startTabRename(t,li,label)};li.append(edit);
        const close=document.createElement('button');close.type='button';close.className='image-lyrics-tab-close';close.title='Close tab';close.setAttribute('aria-label','Close '+t.name);close.disabled=tabs.length<=1;close.textContent='×';
        close.onclick=e=>{e.stopPropagation();const i=tabs.indexOf(t);t.blocks.forEach(revoke);tabs=tabs.filter(v=>v!==t);if(active===t.id){active=tabs[Math.max(0,i-1)].id;selected=0}render();sync()};li.append(close);
        tabsEl.append(li);
    });
    add.disabled=tabs.length>=10;
}
function choose(i){selected=i;scrollTop=0;renderBlocks();updatePreview();sync()}
function assign(i,file){if(!file)return;const b=tab()?.blocks[i];if(!b||b.file)return;if(!file.type?.startsWith('image/')){status('Choose an image file to fill this block.',true);return}b.file=file;b.url=URL.createObjectURL(file);selected=i;if(i===tab().blocks.length-1)tab().blocks.push({file:null,url:''});status('');render();sync()}
function clearBlock(i){const b=tab()?.blocks[i];if(!b?.file)return;revoke(b);b.file=null;b.url='';selected=i;scrollTop=0;status('Image cleared from block '+(i+1)+'.');render();sync()}
function removeBlock(i){const t=tab();if(t.blocks.length<=1)return;revoke(t.blocks[i]);t.blocks.splice(i,1);if(i<selected)selected--;else if(selected>=t.blocks.length)selected=t.blocks.length-1;render();sync()}
function makeBlock(b,i,count){const a=document.createElement('article');a.className='image-lyrics-block'+(selected===i?' is-selected':'');a.tabIndex=0;a.setAttribute('aria-label','Image block '+(i+1));
const h=document.createElement('header');h.className='image-lyrics-block__header';const title=document.createElement('h3');title.textContent=b.file?.name||('Block '+(i+1));title.title=title.textContent;h.append(title);
if(count>1||b.file){const x=document.createElement('button');x.type='button';x.className='image-lyrics-block__remove';x.title=b.file?'Clear image':'Remove empty block';x.setAttribute('aria-label',b.file?'Clear image from block '+(i+1):'Remove empty block '+(i+1));x.innerHTML='<i class="fa-solid fa-xmark" aria-hidden="true"></i>';x.onclick=e=>{e.stopPropagation();if(b.file)clearBlock(i);else removeBlock(i)};h.append(x)}a.append(h);
const label=document.createElement('label');label.className='image-lyrics-dropzone';label.dataset.imageDropzone=i;
const input=document.createElement('input');input.type='file';input.accept='image/*';input.className='image-lyrics-file-input';input.disabled=!!b.file;input.setAttribute('aria-label','Choose an image for block '+(i+1));input.onchange=e=>assign(i,e.target.files?.[0]);
const help=document.createElement('span');help.className='image-lyrics-dropzone__content';help.innerHTML='<i class="fa-solid fa-cloud-arrow-up" aria-hidden="true"></i><strong>Drop an image here</strong><span>or choose a file</span>';
const img=document.createElement('img');img.className='image-lyrics-block__image';img.alt='';img.hidden=!b.url;if(b.url)img.src=b.url;label.append(input,help,img);
label.addEventListener('click',e=>{if(b.file){e.preventDefault();choose(i)}});
['dragenter','dragover'].forEach(k=>label.addEventListener(k,e=>{e.preventDefault();label.classList.add('is-dragging')}));
['dragleave','drop'].forEach(k=>label.addEventListener(k,e=>{e.preventDefault();label.classList.remove('is-dragging')}));
label.addEventListener('drop',e=>assign(i,e.dataTransfer?.files?.[0]));a.onclick=e=>{if(e.target.closest('button,label,input'))return;choose(i)};a.onkeydown=e=>{if(e.target===a&&['Enter',' '].includes(e.key)){e.preventDefault();choose(i)}};a.append(label);return a}
function renderBlocks(){blocksEl.replaceChildren();tab().blocks.forEach((b,i)=>blocksEl.append(makeBlock(b,i,tab().blocks.length)));$('image-lyrics-selected-title').textContent=block()?.file?.name||('Block '+(selected+1))}
function updatePreviewPosition(){if(preview.hidden||!preview.naturalWidth||!stage.clientWidth)return;const renderedHeight=preview.naturalHeight*stage.clientWidth/preview.naturalWidth,scrollScale=stage.clientWidth/1920,maxPreviewScroll=Math.max(0,renderedHeight-stage.clientHeight);preview.style.position='absolute';preview.style.left='0';preview.style.top=renderedHeight<=stage.clientHeight?(stage.clientHeight-renderedHeight)/2+'px':-Math.min(maxPreviewScroll,Math.max(0,scrollTop*scrollScale))+'px';preview.style.margin='0';preview.style.transform=''}
function updatePreview(){const b=block(),sourceUrl=b?.url||'',visible=!!sourceUrl&&preview.dataset.previewFailedUrl!==sourceUrl;preview.hidden=!visible;empty.hidden=visible;if(visible){if(preview.dataset.previewUrl!==sourceUrl){preview.dataset.previewUrl=sourceUrl;preview.dataset.previewFailedUrl='';preview.onload=updatePreviewPosition;preview.onerror=()=>{if(preview.dataset.previewUrl!==sourceUrl||block()?.url!==sourceUrl)return;preview.dataset.previewFailedUrl=sourceUrl;preview.hidden=true;empty.hidden=false;preview.removeAttribute('src');status('Unable to preview this image. Choose another file.',true)};preview.src=sourceUrl}updatePreviewPosition()}else{preview.dataset.previewUrl='';preview.onload=null;preview.onerror=null;if(preview.hasAttribute('src'))preview.removeAttribute('src');preview.style.transform=''}
const has=lineup().length>0;sendBtn.disabled=!has;sendBtn.title=has?'Choose where to broadcast Image Lyrics':'Add content to the active lineup before broadcasting';const enabled=has&&(isImagePromptOpen()||imageNdiActive);Object.values(controls).forEach(e=>e.disabled=!enabled);controls.play.setAttribute('aria-pressed',String(!paused));const icon=controls.play.querySelector('i');if(icon)icon.className=paused?'fa-solid fa-play':'fa-solid fa-pause'}
function render(){renderTabs();renderBlocks();updatePreview();queueImageSharePublish()}
function send(m){if(popup&&!popup.closed){if(nativeOutput)tauriBridge.sendToImageOutput(m);else popup.postMessage(m,location.origin==='null'?'*':location.origin)}}
function sendInit(){const l=lineup();send({type:prefix+'init',lineup:l,currentIndex:Math.max(0,l.findIndex(x=>x.blockIndex===selected)),speed,paused,scrollTop});queueImageSharePublish()}
function sync(){if(ready&&popup&&!popup.closed)sendInit();else queueImageSharePublish()}
function fileToBase64(file){
    return file.arrayBuffer().then(buffer=>{
        const bytes=new Uint8Array(buffer);let binary='';
        for(let offset=0;offset<bytes.length;offset+=0x8000)binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000));
        return btoa(binary);
    });
}
async function saveLineup(){
    const savedTabs=await Promise.all(tabs.map(async t=>({
        name:t.name,
        blocks:await Promise.all(t.blocks.filter(b=>b.file).map(async b=>({
            name:b.file.name,type:b.file.type,data:await fileToBase64(b.file)
        })))
    })));
    if(!savedTabs.some(t=>t.blocks.length)){status('Image lineup is empty. Save was unsuccessful.',true);return}
    const payload={format:'eclyrics-image-lineup',version:1,tabs:savedTabs};
    const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob),link=document.createElement('a');
    const filename=(tab()?.name||'Image Lineup').replace(/[^a-z0-9_-]+/gi,'_').slice(0,60)||'Image_Lineup';
    link.href=url;link.download=filename+'_image_lineup.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    status('Image lineup saved as JSON.');
}
async function loadLineup(file){
    const created=[];
    try{
        const payload=JSON.parse(await file.text());
        if(payload?.format!=='eclyrics-image-lineup'||payload.version!==1||!Array.isArray(payload.tabs)||!payload.tabs.length||payload.tabs.length>10)throw new Error('Invalid image lineup');
        const restored=payload.tabs.map((savedTab,index)=>{
            if(!Array.isArray(savedTab.blocks))throw new Error('Invalid image blocks');
            const blocks=savedTab.blocks.map((savedBlock,blockIndex)=>{
                if(typeof savedBlock?.type!=='string'||!savedBlock.type.startsWith('image/')||typeof savedBlock.data!=='string')throw new Error('Invalid image data');
                const raw=atob(savedBlock.data),bytes=new Uint8Array(raw.length);
                for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
                const imageFile=new File([bytes],typeof savedBlock.name==='string'?savedBlock.name:('Image '+(blockIndex+1)),{type:savedBlock.type});
                const url=URL.createObjectURL(imageFile);created.push(url);
                return {file:imageFile,url};
            });
            while(blocks.length<Math.max(2,savedTab.blocks.length+1))blocks.push({file:null,url:''});
            return {id:index+1,name:typeof savedTab.name==='string'&&savedTab.name.trim()?savedTab.name.trim():('Tab '+(index+1)),blocks};
        });
        tabs.forEach(t=>t.blocks.forEach(revoke));
        tabs=restored;tabId=restored.length;active=restored[0].id;selected=0;scrollTop=0;
        render();sync();status('Image lineup loaded.');
    }catch(error){
        created.forEach(url=>URL.revokeObjectURL(url));
        status('That file is not a valid Image Lyrics lineup JSON.',true);
    }
}
function maxImageScroll(){return preview.naturalWidth?Math.max(0,preview.naturalHeight*IMAGE_STAGE_WIDTH/preview.naturalWidth-IMAGE_STAGE_HEIGHT):0}
function stopImageNdiPreviewScroll(){if(imageNdiScrollFrame)cancelAnimationFrame(imageNdiScrollFrame);imageNdiScrollFrame=0;imageNdiScrollAt=null}
function startImageNdiPreviewScroll(){if(imageNdiScrollFrame||!imageNdiActive||isImagePromptOpen()||paused)return;const tick=timestamp=>{imageNdiScrollFrame=0;if(!imageNdiActive||isImagePromptOpen()||paused){imageNdiScrollAt=null;return}if(imageNdiScrollAt!==null){const elapsed=Math.max(0,Math.min(50,timestamp-imageNdiScrollAt));scrollTop=Math.min(maxImageScroll(),scrollTop+speed*elapsed*0.06);imageShareSampledAt=Date.now();updatePreviewPosition();if(scrollTop>=maxImageScroll()){paused=true;imageShareSeekVersion++;updatePreview();queueImageSharePublish();return}}imageNdiScrollAt=timestamp;imageNdiScrollFrame=requestAnimationFrame(tick)};imageNdiScrollFrame=requestAnimationFrame(tick)}
function applyControllerImageControl(action,extra={}){
    const items=lineup(),index=items.findIndex(item=>item.blockIndex===selected);
    switch(action){
        case 'playPause':paused=!paused;if(paused)stopImageNdiPreviewScroll();else startImageNdiPreviewScroll();break;
        case 'pause':paused=true;stopImageNdiPreviewScroll();break;
        case 'previous':case 'next':case 'select':{const target=action==='previous'?index-1:action==='next'?index+1:Number(extra.index);if(!Number.isInteger(target)||!items[target])return;selected=items[target].blockIndex;scrollTop=0;paused=true;stopImageNdiPreviewScroll();renderBlocks();break}
        case 'scrollBy':paused=true;stopImageNdiPreviewScroll();scrollTop=Math.max(0,Math.min(maxImageScroll(),scrollTop-(Number(extra.delta)||0)));break;
        case 'top':paused=true;stopImageNdiPreviewScroll();scrollTop=0;break;
        case 'speed':speed=Math.max(.1,Math.min(IMAGE_MAX_SPEED,Number(extra.speed)||.5));controls.speed.value=String(speed);$('image-lyrics-speed-value').value=speed.toFixed(1);break;
        case 'speedNudge':{const delta=Number(extra.delta)||0;speed=Math.max(.1,Math.min(IMAGE_MAX_SPEED,speed+delta));controls.speed.value=String(speed);$('image-lyrics-speed-value').value=speed.toFixed(1);if(delta>0&&paused){paused=false;startImageNdiPreviewScroll()}else if(speed<=.1&&delta<0){paused=true;stopImageNdiPreviewScroll()}break}
        default:return;
    }
    imageShareSampledAt=Date.now();imageShareSeekVersion++;updatePreviewPosition();updatePreview();queueImageSharePublish();
}
function control(action,extra={}){const message={type:prefix+'control',action,...extra};send(message);if(imageNdiActive&&!isImagePromptOpen())applyControllerImageControl(action,extra)}
function open(){if(!lineup().length){status('Add at least one image before broadcasting.',true);return}if(nativeOutput){const alreadyOpen=tauriBridge.isImageOutputOpen();popup=tauriBridge.openImageOutput(new URL('image-prompter.html',document.baseURI).href,{width:1920,height:1080});if(!popup){status('Unable to open the Image Lyrics prompter window.',true);return}if(!alreadyOpen)ready=false;popup.focus();if(ready)sendInit();else setTimeout(()=>{if(!ready)sendInit()},300)}else{popup=window.open(new URL('image-prompter.html',document.baseURI).href,'eclyricsImagePrompter','width=1920,height=1080,resizable=yes');if(!popup){status('Allow pop-ups to open the image prompter.',true);return}ready=false;popup.focus();setTimeout(sendInit,300)}updatePreview()}
exportButton.addEventListener('click',saveLineup);
importButton.addEventListener('click',()=>importInput.click());
importInput.addEventListener('change',event=>{
    const file=event.target.files?.[0];
    if(file)loadLineup(file);
    event.target.value='';
});
add.onclick=()=>{if(tabs.length>=10)return;const id=++tabId;tabs.push({id,name:'Tab '+id,blocks:Array.from({length:2},()=>({file:null,url:''}))});active=id;selected=0;render()};
sendBtn.onclick=openImageShareDialog;controls.play.onclick=()=>control('playPause');controls.prev.onclick=()=>control('previous');controls.next.onclick=()=>control('next');controls.up.onclick=()=>control('scrollBy',{delta:100});controls.down.onclick=()=>control('scrollBy',{delta:-100});controls.top.onclick=()=>control('top');
controls.speed.oninput=()=>{speed=Number(controls.speed.value);$('image-lyrics-speed-value').value=speed.toFixed(1);control('speed',{speed})};
function closeShortcuts(){shortcutsDialog.hidden=true;shortcutsButton.setAttribute('aria-expanded','false');shortcutsButton.focus()}
shortcutsButton.onclick=()=>{shortcutsDialog.hidden=false;shortcutsButton.setAttribute('aria-expanded','true');shortcutsClose.focus()};
shortcutsClose.onclick=closeShortcuts;shortcutsBackdrop.onclick=closeShortcuts;
shareElements.close?.addEventListener('click',closeImageShareDialog);
shareElements.backdrop?.addEventListener('click',closeImageShareDialog);
shareElements.copy?.addEventListener('click',()=>void copyImageShareLink());
shareElements.revoke?.addEventListener('click',revokeImageShare);
shareElements.apply?.addEventListener('click',()=>void applyImageBroadcastOutputs());
shareElements.ndiStop?.addEventListener('click',()=>void stopImageNdiOutput());
[shareElements.externalSelected,shareElements.ndiSelected,shareElements.linkSelected].forEach(element=>element?.addEventListener('change',()=>{shareElements.apply.disabled=!imageShareSignedIn}));
shareElements.ndiRuntimeLink?.addEventListener('click',event=>{
    if(!nativeOutput)return;
    event.preventDefault();
    void tauriBridge.openNdiRuntimePage().catch(()=>{shareElements.ndiStatus.textContent='Could not open the NDI page. Visit ndi.video in your browser.';shareElements.ndiStatus.classList.add('is-error')});
});
shareDialog?.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();closeImageShareDialog()}});
document.addEventListener('eclyrics-auth-changed',event=>{
    const user=event.detail?.user;
    imageShareSignedIn=Boolean(user?.uid&&!user.isAnonymous);
    updateImageShareControls();
});
document.addEventListener('eclyrics-prompt-share-changed',event=>{
    updateImageShareControls();
    if(event.detail?.kind==='image'&&event.detail.message)shareStatus(event.detail.message);
});
if(window.__eclyricsAuth?.ready){
    const user=window.__eclyricsAuth.user;
    imageShareSignedIn=Boolean(user?.uid&&!user.isAnonymous);
}
imageShareTick=window.setInterval(()=>{
    const sharing=shareImageState();
    if(sharing?.remote.shareToken&&sharing.remote.activeKind==='image'&&!paused&&Date.now()-imageShareLastSentAt>=250){
        void queueImageSharePublish(true);
    }
},250);
window.addEventListener('pagehide',()=>{window.clearInterval(imageShareTick);if(imageChooserStateTimer)window.clearInterval(imageChooserStateTimer)},{once:true});
updateImageShareControls();
function handlePrompterMessage(message){
    if(typeof message?.type!=='string'||!message.type.startsWith(prefix))return;
    if(message.type===prefix+'ready'){ready=true;sendInit();return}
    if(message.type!==prefix+'state')return;
    const item=lineup()[message.currentIndex],nextSelected=item?item.blockIndex:selected,selectionChanged=nextSelected!==selected;
    if(item)selected=nextSelected;
    if(Number.isFinite(message.scrollTop)){
        scrollTop=message.scrollTop;
        imageShareSampledAt=Number.isFinite(message.sampledAt)?message.sampledAt:Date.now();
    }
    if(Number.isSafeInteger(message.seekVersion))imageShareSeekVersion=message.seekVersion;
    if(typeof message.paused==='boolean')paused=message.paused;
    if(Number.isFinite(message.speed)){speed=message.speed;controls.speed.value=String(speed);$('image-lyrics-speed-value').value=speed.toFixed(1)}
    if(selectionChanged)renderBlocks();
    updatePreview();
    queueImageSharePublish();
}
if(nativeOutput)tauriBridge.onImageOutputMessage(handlePrompterMessage);else window.addEventListener('message',e=>{if(e.source!==popup)return;handlePrompterMessage(e.data)});
window.addEventListener('resize', updatePreview);if(typeof ResizeObserver==='function')new ResizeObserver(updatePreviewPosition).observe(stage);stage.addEventListener('wheel',event=>{if(event.ctrlKey||event.metaKey)return;event.preventDefault();if(!preview.naturalWidth)return;const logicalDelta=event.deltaY*1920/stage.clientWidth;if(popup&&!popup.closed){control('scrollBy',{delta:-logicalDelta});return}if(imageNdiActive){control('scrollBy',{delta:-logicalDelta});return}const renderedHeight=preview.naturalHeight*stage.clientWidth/preview.naturalWidth,maxLogicalScroll=Math.max(0,(renderedHeight-stage.clientHeight)*1920/stage.clientWidth);scrollTop=Math.max(0,Math.min(maxLogicalScroll,scrollTop+logicalDelta));imageShareSampledAt=Date.now();imageShareSeekVersion++;updatePreviewPosition();queueImageSharePublish()},{passive:false});setInterval(()=>{if(popup?.closed){popup=null;ready=false;imageExternalActive=false;updatePreview();if(imageNdiActive&&!paused)startImageNdiPreviewScroll()}},1000);
document.addEventListener('keydown', (event) => {
    if (!shortcutsDialog.hidden) {
        resetImageArrow();
        event.stopImmediatePropagation();
        if (event.code === 'Escape') { event.preventDefault(); closeShortcuts(); }
        if (event.code === 'Tab') {
            const focusable = [...shortcutsDialog.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
                .filter(element => element.getClientRects().length);
            if (focusable.length) {
                event.preventDefault();
                const first = focusable[0], last = focusable[focusable.length - 1];
                if (event.shiftKey && (document.activeElement === first || !shortcutsDialog.contains(document.activeElement))) last.focus();
                else if (!event.shiftKey && (document.activeElement === last || !shortcutsDialog.contains(document.activeElement))) first.focus();
            }
        }
        return;
    }
    if (event.code !== 'ArrowLeft' && event.code !== 'ArrowRight') resetImageArrow();
    if (event.repeat && event.code !== 'ArrowUp' && event.code !== 'ArrowDown') { resetImageArrow(); return; }
    const isInteractive = event.target.closest('button, a, input, textarea, select, [role="tab"], [contenteditable="true"]');
    if (!panel.classList.contains('is-active') || event.defaultPrevented || event.ctrlKey ||
        event.metaKey || event.altKey || isInteractive) { resetImageArrow(); return; }

    let action = null;
    let values = {};
    if (event.code === 'Backquote') action = 'send';
    else if (event.code === 'Space') action = 'playPause';
    else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
        if (!matchImageArrow(event.code, event.repeat)) { event.preventDefault(); return; }
        action = event.code === 'ArrowLeft' ? 'previous' : 'next';
    }
    else if (event.code === 'ArrowUp' || event.code === 'ArrowDown') {
        action = 'scrollBy';
        values.delta = event.code === 'ArrowUp' ? 100 : -100;
    } else if (event.code === 'KeyT') action = 'top';
    else if (/^Digit[0-9]$/.test(event.code)) {
        const speedPreset = window.EclyricsPrompterShortcuts?.getScrollSpeedPreset(event.code);
        if (speedPreset === null || speedPreset === undefined) return;
        speed = speedPreset;
        controls.speed.value = String(speed);
        $('image-lyrics-speed-value').value = speed.toFixed(1);
        action = 'speed';
        values.speed = speed;
    } else if (event.code === 'NumpadAdd' || event.code === 'NumpadSubtract') {
        action = 'speedNudge';
        values.delta = event.code === 'NumpadAdd' ? 0.1 : -0.1;
    }
    if (!action) return;
    event.preventDefault();
    if (action === 'send') openImageShareDialog();
    else control(action, values);
}, true);
const id=++tabId;tabs.push({id,name:'Tab '+id,blocks:Array.from({length:2},()=>({file:null,url:''}))});active=id;render();
})();
