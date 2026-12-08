const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');const {randomUUID,createHash}=require('node:crypto');
const {BaseWindow,WebContentsView,session}=require('electron');const {inspectPreview}=require('./preview-dom.cjs');
const sensitive=/password|passcode|credential|secret|(?:api|access)[-_ ]?key|token|otp|one[-_ ]?time|cvv|cvc|密码|验证码|密钥/i;
const secretToken=/(?:Bearer\s+|\bsk-|\bghp_|\bgithub_pat_|\bAIza)[A-Za-z0-9_+.=/:-]+|(?:password|secret|api.?key|access.?token|session)\s*[:=]\s*[^\s,;]+/i;
const challenge=/captcha|turnstile|challenge-platform|人机验证|人机校验/i;
const redact=text=>String(text??'').replace(/(?:Bearer\s+|\bsk-|\bghp_|\bgithub_pat_|\bAIza)[A-Za-z0-9_+.=/:-]+/gi,'[已隐藏]').replace(/((?:password|secret|api.?key|access.?token|session)\s*[:=]\s*)[^\s,;]+/gi,'$1[已隐藏]').replace(/\b\d{6}\b/g,'[已隐藏]');
const interactiveRoles=new Set(['button','link','textbox','searchbox','combobox','checkbox','radio','switch','tab','menuitem','menuitemcheckbox','menuitemradio','option','slider','spinbutton','listbox','treeitem','gridcell','menubar','tablist','textarea']);
const skipRoles=new Set(['InlineTextBox','LineBreak','none','presentation','LayoutTable','LayoutTableRow','LayoutTableCell']);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function cdp(entry){const debug=entry.view.webContents.debugger;if(!debug.isAttached())debug.attach('1.3');return debug;}
async function send(entry,method,args={},sessionId){return sessionId?cdp(entry).sendCommand(method,args,sessionId):cdp(entry).sendCommand(method,args);}
async function initialize(entry){if(entry.cdpReady)return;entry.childSessions=new Map();entry.axTargets=new Map();
 const listener=(_event,method,params,sessionId)=>{
  if(method==='Target.attachedToTarget'&&params.targetInfo?.type==='iframe')entry.childSessions.set(params.sessionId,params.targetInfo);
  if(method==='Target.detachedFromTarget')entry.childSessions.delete(params.sessionId);
  if(method==='Page.javascriptDialogOpening')entry.dialog={type:params.type,message:redact(params.message).slice(0,2000),defaultPrompt:undefined,sessionId};
  if(method==='Page.javascriptDialogClosed')entry.dialog=null;
  if(method==='Page.screencastFrame'){void recordFrame(entry,params,sessionId);}
 };
 cdp(entry).on('message',listener);entry.cdpListener=listener;entry.cdpReady=true;
 await send(entry,'Page.enable');await send(entry,'Accessibility.enable');await send(entry,'Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true}).catch(()=>{});
}
async function contexts(entry){await initialize(entry);const result=[];
 for(const[sessionId,targetInfo]of[[undefined,undefined],...entry.childSessions.entries()]){
  if(targetInfo?.url&&/\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)/i.test(targetInfo.url))continue;
  try{const tree=await send(entry,'Page.getFrameTree',{},sessionId);const mainId=tree.frameTree.frame.id;const frames=[];const collect=node=>{frames.push(node.frame);for(const child of node.childFrames??[])collect(child);};collect(tree.frameTree);
   for(const frame of frames){if(frame.url&&/\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)/i.test(frame.url))continue;try{const world=await send(entry,'Page.createIsolatedWorld',{frameId:frame.id,worldName:'duolawork-preview-safe'},sessionId);result.push({sessionId,frameId:frame.id,contextId:world.executionContextId,isMainFrame:!sessionId&&frame.id===mainId});}catch{}}
  }catch{}
 }return result;
}
async function inspectContext(entry,context,operation='guard'){
 const result=await send(entry,'Runtime.evaluate',{expression:'('+inspectPreview.toString()+')('+JSON.stringify({operation})+')',contextId:context.contextId,returnByValue:true,awaitPromise:true},context.sessionId);
 if(result.exceptionDetails)throw new Error('无法安全读取此预览页面');const value=result.result?.value??{};if(value.error)throw new Error(value.error);return value;
}
async function guards(entry,allowSensitive=false){if(entry.dialog)throw new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理');const list=await contexts(entry);if(!list.length)throw new Error('预览页尚未就绪');let privatePage=false;
 for(const context of list){const state=await inspectContext(entry,context);if(state.sensitive)privatePage=true;}
 if(privatePage&&!allowSensitive)throw new Error('页面包含私密输入，请手动操作。');return{contexts:list,sensitive:privatePage};
}
function protectedAx(nodes){return nodes.some(node=>node.properties?.some(item=>item.name==='protected'&&item.value?.value===true)||
 ['textbox','searchbox','combobox'].includes(node.role?.value)&&sensitive.test(node.name?.value??''));}
async function snapshot(entry,args){const checks=await guards(entry,true);let privatePage=checks.sensitive;const revision=entry.revision;const tree=[];const targets=[];entry.axTargets.clear();
 const mainFrameId=checks.contexts[0]?.frameId;let contextNodes=0;
 for(const context of checks.contexts){
  const{nodes}=await send(entry,'Accessibility.getFullAXTree',{frameId:context.frameId},context.sessionId);if(protectedAx(nodes??[]))privatePage=true;
  for(const node of nodes??[]){if(node.ignored)continue;const role=String(node.role?.value??'');if(skipRoles.has(role))continue;
   const rawName=redact(node.name?.value).trim();const props=(node.properties??[]).filter(item=>['checked','selected','disabled','expanded','level','required'].includes(item.name)).map(item=>({name:item.name,value:item.value?.value}));
   const isFocusableGeneric=role==='generic'&&Boolean(rawName)&&(node.properties??[]).some(item=>(item.name==='focusable'||item.name==='clickable')&&item.value?.value===true);
   const isTarget=Boolean(node.backendDOMNodeId)&&(interactiveRoles.has(role)||isFocusableGeneric);
   if(!isTarget){if(!rawName&&role!=='RootWebArea')continue;if(contextNodes>=250)continue;contextNodes++;}
   const name=rawName.slice(0,isTarget?300:140);
   const ref='a_'+createHash('sha256').update(String(context.sessionId??'main')+context.frameId).digest('hex').slice(0,8)+'_'+String(node.backendDOMNodeId??node.nodeId).replace(/[^\w-]/g,'_');
   const item={ref,id:ref,role,name,...(context.frameId!==mainFrameId?{frameId:context.frameId}:{}),...(props.length?{properties:props}:{})};
   if(isTarget){entry.axTargets.set(ref,{...context,backendNodeId:node.backendDOMNodeId,revision});targets.push(item);}
   tree.push(item);
  }
 }
 if(revision!==entry.revision)throw new Error('预览页面已变化，请重新获取快照');
 if(privatePage){entry.axTargets.clear();return{title:'',text:'',tree:[],targets:[],sensitive:true};}
 const main=await inspectContext(entry,checks.contexts[0],'snapshot');let screenshotBase64;
 if(args.screenshot){const image=await entry.view.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true});await guards(entry);if(revision!==entry.revision)throw new Error('预览页面已变化，请重试');if(!image.isEmpty())screenshotBase64=image.toPNG().toString('base64');}
 return{title:main.title,text:main.text,tree,targets,sensitive:false,screenshotBase64,errors:entry.errors.slice(-20)};
}
async function target(entry,id){const target=entry.axTargets?.get(id);if(!target||target.revision!==entry.revision)throw new Error('网页目标已变化，请重新获取快照');
 const result=await send(entry,'DOM.resolveNode',{backendNodeId:target.backendNodeId,executionContextId:target.contextId},target.sessionId);
 if(!result.object?.objectId)throw new Error('网页目标已失效，请重新获取快照');return{...target,objectId:result.object.objectId};
}
async function callOn(entry,target,fn,arg){const result=await send(entry,'Runtime.callFunctionOn',{objectId:target.objectId,functionDeclaration:fn.toString(),arguments:arg===undefined?[]:[{value:arg}],returnByValue:true,awaitPromise:true},target.sessionId);
 if(result.exceptionDetails)throw new Error('网页控件操作失败');return result.result?.value;
}
async function inspectTarget(entry,target){const info=await callOn(entry,target,function(){const rect=this.getBoundingClientRect();const style=getComputedStyle(this);return{connected:this.isConnected,visible:rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none',disabled:Boolean(this.disabled),type:this.type||'',private:[this.name,this.id,this.autocomplete,this.placeholder,this.getAttribute('aria-label')].join(' '),label:this.getAttribute('aria-label')||this.innerText||this.getAttribute('title')||'',tag:this.tagName,href:this.getAttribute('href'),action:this.form?.action??this.closest('form')?.action??''};});
 if(!info?.connected||!info.visible||info.disabled)throw new Error('网页目标不可操作，请重新获取快照');if(info.type==='password'||sensitive.test(info.private))throw new Error('请手动输入私密内容');
 return{label:redact(info.label).slice(0,200),targetStamp:JSON.stringify([target.backendNodeId,info.label,info.href,info.action,info.type,info.tag])};
}
async function act(entry,args,inspectOnly=false){await guards(entry);const revision=entry.revision;
 if(args.action==='scroll'){if(!inspectOnly)await send(entry,'Runtime.evaluate',{expression:`scrollBy(${Math.max(-2000,Math.min(2000,Number(args.deltaX)||0))},${Math.max(-2000,Math.min(2000,Number(args.deltaY)||0))})`});return{ok:true,label:'滚动页面',targetStamp:'scroll:'+revision};}
 const current=await target(entry,args.targetId);const checked=await inspectTarget(entry,current);if(inspectOnly)return checked;
 if(args.targetStamp!==checked.targetStamp)throw new Error('网页目标已变化，请重新确认');
 if(args.action==='click'){
  if(current.isMainFrame){
   const box=await callOn(entry,current,function(){this.scrollIntoView({block:'center',inline:'center'});const r=this.getBoundingClientRect();
    const x=r.left+r.width/2,y=r.top+r.height/2;return{x,y,inView:r.width>0&&r.height>0&&x>=0&&y>=0&&x<=innerWidth&&y<=innerHeight};});
   if(box?.inView){
    const x=Math.round(box.x),y=Math.round(box.y);
    await send(entry,'Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
    await send(entry,'Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x,y});
    await send(entry,'Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x,y});
   }else await callOn(entry,current,function(){this.click();});
  }else await callOn(entry,current,function(){this.scrollIntoView({block:'center',inline:'center'});this.click();});
 }else if(args.action==='type'){
  if(typeof args.text!=='string'||args.text.length>16000||sensitive.test(args.text)||secretToken.test(args.text))throw new Error('请手动输入私密内容，普通文本最多 16,000 字符');
  const outcome=await callOn(entry,current,function(text){if(this.readOnly||this.getAttribute?.('aria-readonly')==='true')return null;this.scrollIntoView({block:'center',inline:'center'});this.focus();
   if(this.isContentEditable){const hadText=Boolean(this.textContent);const sel=window.getSelection();if(sel){const r=document.createRange();r.selectNodeContents(this);sel.removeAllRanges();sel.addRange(r);}return{mode:'contenteditable',hadText};}
   if(this instanceof HTMLInputElement||this instanceof HTMLTextAreaElement){const proto=this instanceof HTMLInputElement?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(this,text);this.dispatchEvent(new Event('input',{bubbles:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return{mode:'input'};}
   return null;},args.text);if(!outcome)throw new Error('此控件不支持普通文本输入');
  if(outcome.mode==='contenteditable'){
   if(outcome.hadText){await send(entry,'Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8,nativeVirtualKeyCode:8},current.sessionId);await send(entry,'Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8,nativeVirtualKeyCode:8},current.sessionId);}
   if(args.text)await send(entry,'Input.insertText',{text:args.text},current.sessionId);
  }
 }else if(args.action==='select'){const ok=await callOn(entry,current,function(value){if(!(this instanceof HTMLSelectElement))return false;this.value=value;this.dispatchEvent(new Event('input',{bubbles:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return this.value===value;},String(args.value??''));if(!ok)throw new Error('无法选择此选项');
 }else if(args.action==='upload'){if(!Array.isArray(args.files)||!args.files.length)throw new Error('请选择上传文件');await send(entry,'DOM.setFileInputFiles',{files:args.files,backendNodeId:current.backendNodeId},current.sessionId);
 }else if(args.action==='press'){const key=String(args.key??'');if(!/^(Enter|Escape|Tab|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|(?:Control|Meta|Alt|Shift)\+\w|[A-Za-z0-9 ])$/.test(key))throw new Error('不支持的按键');await send(entry,'DOM.focus',{backendNodeId:current.backendNodeId},current.sessionId);const parts=key.split('+');const plain=parts.at(-1);const modifiers=parts.includes('Alt')?1:parts.includes('Control')?2:parts.includes('Meta')?4:parts.includes('Shift')?8:0;await send(entry,'Input.dispatchKeyEvent',{type:'keyDown',key:plain,modifiers,...(plain.length===1&&!modifiers?{text:plain}:{})},current.sessionId);await send(entry,'Input.dispatchKeyEvent',{type:'keyUp',key:plain,modifiers},current.sessionId);
 }else if(args.action==='hover'||args.action==='drag'){
  await send(entry,'DOM.scrollIntoViewIfNeeded',{backendNodeId:current.backendNodeId},current.sessionId);const box=await send(entry,'DOM.getBoxModel',{backendNodeId:current.backendNodeId},current.sessionId);const point={x:(box.model.content[0]+box.model.content[4])/2,y:(box.model.content[1]+box.model.content[5])/2};await send(entry,'Input.dispatchMouseEvent',{type:'mouseMoved',...point},current.sessionId);
  if(args.action==='drag'){const destination=await target(entry,args.toTargetId);await inspectTarget(entry,destination);if(destination.sessionId!==current.sessionId||destination.frameId!==current.frameId)throw new Error('跨框架拖拽请手动操作');const next=await send(entry,'DOM.getBoxModel',{backendNodeId:destination.backendNodeId},destination.sessionId);const end={x:(next.model.content[0]+next.model.content[4])/2,y:(next.model.content[1]+next.model.content[5])/2};await send(entry,'Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point},current.sessionId);for(let n=1;n<=10;n++)await send(entry,'Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:point.x+(end.x-point.x)*n/10,y:point.y+(end.y-point.y)*n/10},current.sessionId);await send(entry,'Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...end},current.sessionId);}
 }else throw new Error('不支持的预览操作');
 return{ok:true,...checked};
}
async function evaluate(entry,args){await guards(entry);const expression=args.expression;if(typeof expression!=='string'||expression.length>64000)throw new Error('求值表达式过长或格式不正确');
 if(challenge.test(expression)||/document\s*\.\s*cookie|localStorage|sessionStorage|indexedDB|credentials|clipboard|password|input[^\n]*value|fetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/i.test(expression))throw new Error('此表达式涉及私密数据、网络写入或验证，请手动操作');
 const{contexts:list}=await guards(entry);const result=await send(entry,'Runtime.evaluate',{expression,contextId:list[0].contextId,returnByValue:true,awaitPromise:true,timeout:5000});await guards(entry);
 if(result.exceptionDetails)throw new Error('网页表达式执行失败：'+redact(result.exceptionDetails.text));const raw=JSON.stringify(result.result?.value??result.result?.description??null);const text=redact(raw);return{text:Buffer.byteLength(text)>65536?Buffer.from(text).subarray(0,65536).toString('utf8'):text,truncated:Buffer.byteLength(text)>65536};
}
async function waitFor(entry,args){if(![args.text,args.selector,args.url].some(value=>typeof value==='string'&&value))throw new Error('请指定要等待的文本、选择器或地址');if(challenge.test([args.text,args.selector,args.url].join(' ')))throw new Error('人机验证须由用户手动完成，不能自动等待或操作');const until=Date.now()+Math.max(100,Math.min(15000,Number(args.timeoutMs)||5000));
 while(Date.now()<until){const{contexts:list}=await guards(entry);const result=await send(entry,'Runtime.evaluate',{expression:'('+function(input){return(!input.text||(document.body?.innerText??'').includes(input.text))&&(!input.selector||Boolean(document.querySelector(input.selector)))&&(!input.url||location.href.includes(input.url));}.toString()+')('+JSON.stringify({text:args.text,selector:args.selector,url:args.url})+')',contextId:list[0].contextId,returnByValue:true});if(result.exceptionDetails)throw new Error('等待条件格式无效');if(result.result?.value)return{ok:true};await delay(100);}throw new Error('等待网页条件超时');
}
async function dialog(entry,args){await initialize(entry);if(!entry.dialog)return{ok:true,pending:false};if(args.promptText&&(sensitive.test(String(args.promptText))||secretToken.test(String(args.promptText))))throw new Error('请手动输入私密内容');const pending=entry.dialog;await send(entry,'Page.handleJavaScriptDialog',{accept:args.accept===true,...(typeof args.promptText==='string'?{promptText:args.promptText.slice(0,2000)}:{})},pending.sessionId);entry.dialog=null;return{ok:true};}
function isolatedView(width,height){const profile=session.fromPartition('duolawork-render-'+randomUUID());profile.setPermissionRequestHandler((_wc,_p,callback)=>callback(false));profile.setPermissionCheckHandler(()=>false);profile.webRequest.onBeforeRequest((request,callback)=>callback({cancel:!request.url.startsWith('data:')&&!request.url.startsWith('blob:')}));
 const window=new BaseWindow({show:false,width,height});const view=new WebContentsView({webPreferences:{session:profile,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});window.contentView.addChildView(view);view.setBounds({x:0,y:0,width,height});view.webContents.setWindowOpenHandler(()=>({action:'deny'}));return{window,view,close(){if(!window.isDestroyed())window.contentView.removeChildView(view);if(!view.webContents.isDestroyed())view.webContents.close();if(!window.isDestroyed())window.destroy();}};}
const csp="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
async function htmlPreview(args){const html=args.html;if(typeof html!=='string'||Buffer.byteLength(html)>512*1024||/(?:min-|max-)?height\s*:\s*(?:100(?:d|s|l)?vh\b|100%(?!\d))/i.test(html))throw new Error('HTML 应使用自然高度，最多 512 KiB');const width=Math.min(1440,Math.max(240,Number(args.width)||728));const holder=isolatedView(width,800);const messages=[];
 holder.view.webContents.on('console-message',event=>{if(messages.length<30)messages.push({level:event.level,message:redact(event.message).slice(0,1000)});});
 try{const dark=args.appearance==='dark';const source=`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>*{box-sizing:border-box}html,body{height:auto;margin:0;min-width:0;max-width:100%;overflow-wrap:anywhere}:root{color-scheme:${dark?'dark':'light'};--background:${dark?'#10151d':'#fff'};--foreground:${dark?'#e1e7ef':'#253249'};--primary:#456be1;--muted:${dark?'#202936':'#eef2f8'};--border:${dark?'#354051':'#dce2ed'}}body{font-family:system-ui;background:var(--background);color:var(--foreground)}img,svg,canvas{max-width:100%}</style><body>${html}</body>`;
  await holder.view.webContents.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(source));await holder.view.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const contentHeight=await holder.view.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)');if(!Number.isFinite(contentHeight)||contentHeight<1||contentHeight>8192)throw new Error('内容高度超出可预览范围，请使用自然内容高度');holder.window.setSize(width,Math.max(40,contentHeight));holder.view.setBounds({x:0,y:0,width,height:Math.max(40,contentHeight)});await delay(80);
  const image=await holder.view.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true});return{contentHeight,width,console:messages,image:{mimeType:'image/png',base64:image.toPNG().toString('base64')}};
 }finally{holder.close();}}
async function startRecording(entry,args){await guards(entry);if(entry.recording)throw new Error('此标签页正在录制');const file=String(args.file??'');const directory=path.dirname(file);const canonical=await fs.realpath(directory);if(!path.isAbsolute(canonical)||!/^[\w-]+\.webm$/.test(path.basename(file)))throw new Error('无效的录制输出目录');
 const holder=isolatedView(32,32);await holder.view.webContents.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><canvas id="screen"></canvas>'));
 await holder.view.webContents.executeJavaScript(`(()=>{const canvas=document.getElementById('screen');canvas.width=1280;canvas.height=800;const chunks=[];let size=0;globalThis.dwRecorder=new MediaRecorder(canvas.captureStream(12),{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:1800000});globalThis.dwChunks=chunks;dwRecorder.ondataavailable=event=>{size+=event.data.size;if(size<=49*1024*1024)chunks.push(event.data);else if(dwRecorder.state!=='inactive')dwRecorder.stop()};dwRecorder.start(500);globalThis.dwLastFrame=null;globalThis.dwPaintTimer=setInterval(()=>{if(dwLastFrame)canvas.getContext('2d').drawImage(dwLastFrame,0,0)},1000/12);globalThis.dwFrame=data=>new Promise(resolve=>{const image=new Image();image.onload=()=>{canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;canvas.getContext('2d').drawImage(image,0,0);dwLastFrame=image;resolve()};image.onerror=resolve;image.src='data:image/jpeg;base64,'+data})})()`);
 entry.recording={holder,file,bytes:0,frames:0,revision:entry.revision,tail:Promise.resolve(),stopping:false};await send(entry,'Page.startScreencast',{format:'jpeg',quality:75,maxWidth:1920,maxHeight:1200,everyNthFrame:1});return{recording:true,tabId:entry.tabId};}
async function recordFrame(entry,params,sessionId){const record=entry.recording;if(!record)return;await send(entry,'Page.screencastFrameAck',{sessionId:params.sessionId},sessionId).catch(()=>{});if(record.stopping)return;
 record.tail=record.tail.then(async()=>{if(record.stopping)return;try{await guards(entry);if(record.revision!==entry.revision)throw new Error('页面导航后录制已暂停，请重新开始');record.bytes+=Buffer.byteLength(params.data,'base64');if(record.bytes>50*1024*1024){record.capped=true;record.stopping=true;await send(entry,'Page.stopScreencast').catch(()=>{});return;}await record.holder.view.webContents.executeJavaScript('dwFrame('+JSON.stringify(params.data)+')');record.frames++;}catch(error){record.error=error.message;record.stopping=true;await send(entry,'Page.stopScreencast').catch(()=>{});}}).catch(()=>{});
}
async function stopRecording(entry){const record=entry.recording;if(!record)throw new Error('此标签页没有正在录制的画面');record.stopping=true;await send(entry,'Page.stopScreencast').catch(()=>{});await record.tail;
 try{if(record.error)throw new Error(record.error);if(!record.frames)throw new Error('尚未录制到画面，请稍后重试');const base64=await record.holder.view.webContents.executeJavaScript(`new Promise(resolve=>{const done=()=>{clearInterval(dwPaintTimer);dwRecorder.stream.getTracks().forEach(track=>track.stop());dwLastFrame=null;const blob=new Blob(dwChunks,{type:'video/webm'});const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(blob)};if(dwRecorder.state==='inactive')done();else{dwRecorder.onstop=done;dwRecorder.stop()}})`);
  const bytes=Buffer.from(base64,'base64');if(bytes.length>50*1024*1024)throw new Error('录制超过 50 MiB');await fs.writeFile(record.file,bytes,{mode:0o600,flag:'wx'});return{recording:false,frames:record.frames,bytes:bytes.length,capped:Boolean(record.capped)};
 }finally{record.holder.close();entry.recording=null;}}
function dispose(entry){if(entry.recording){entry.recording.stopping=true;entry.recording.holder.close();entry.recording=null;}if(entry.cdpListener&&!entry.view.webContents.isDestroyed())entry.view.webContents.debugger.off('message',entry.cdpListener);}
async function raceDialog(entry,operation,run){
 if(entry.dialog){if(operation==='navigate'||operation==='evaluate')return{pendingDialog:true};throw new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理');}
 let listener;const pending=new Promise((resolve,reject)=>{listener=(_event,method)=>{if(method==='Page.javascriptDialogOpening'){if(operation==='evaluate'||operation==='navigate')resolve({pendingDialog:true});else reject(new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理'));}};cdp(entry).on('message',listener);});
 try{return await Promise.race([run(),pending]);}finally{cdp(entry).off('message',listener);}
}
async function operate(entry,operation,args){await initialize(entry);const run=()=>{if(operation==='snapshot')return snapshot(entry,args);if(operation==='inspect')return act(entry,args,true);if(operation==='act')return act(entry,args);if(operation==='evaluate')return evaluate(entry,args);if(operation==='wait_for')return waitFor(entry,args);if(operation==='dialog')return dialog(entry,args);if(operation==='recording_start')return startRecording(entry,args);if(operation==='recording_stop')return stopRecording(entry);throw new Error('不支持的预览工具');};return operation==='dialog'?run():raceDialog(entry,operation,run);}

module.exports={operate,htmlPreview,dispose,redact,guards,prepare:initialize,raceDialog};
