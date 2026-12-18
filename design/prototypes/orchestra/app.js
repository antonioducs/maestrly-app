const $ = q => document.querySelector(q)
const app = $('#app'), modal = $('#modal')
const escapeText = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const icon = (name, cls='') => name ? `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>` : ''
const button = (action, label, glyph='', cls='btn btn-ghost btn-sm', ds='Button') =>
  `<button type="button" data-ds="${ds}" class="${cls}" data-action="${action}">${icon(glyph)}${label}</button>`
const tool = (action, title, glyph, cls='btn btn-ghost ib-28') =>
  `<button type="button" data-ds="IconButton" aria-label="${title}" title="${title}" class="${cls}" data-action="${action}">${icon(glyph)}</button>`
const models = ['Opus 5.5','GPT-6','Sonnet 5.5','Gemini Pro']
const roles = ['Interface','Backend','Testes','Investigação']
const defaults = [0,1,1,2]
let pool = [...defaults], manager = 0, automatic = true
const issue = 'Troquei minha foto de perfil no celular, mas a web continua mostrando a antiga. Investiga o que está acontecendo?'
const title = 'Sincronização de avatar'
const jobs = [
  {title:'Atualizar avatar na web',repo:'atlas-web',glyph:'globe',state:'wait',task:'Use a versão da imagem para invalidar o cache no navegador.',report:'A URL agora muda quando a versão do avatar muda. Preciso decidir o que mostrar enquanto a nova foto carrega.',file:'Avatar.tsx',branch:'fix/avatar-cache',diff:['- const src = user.avatarUrl','+ const src = withVersion(','+   user.avatarUrl, user.avatarVersion','+ )','  return <img src={src} alt="" />']},
  {title:'Versionar a URL da foto',repo:'atlas-api',glyph:'code-xml',state:'live',task:'Exponha a versão da foto no perfil sem quebrar clientes antigos.',report:'Incluí o campo opcional no perfil. Estou validando a resposta da API nos clientes antigos.',file:'profile.ts',branch:'fix/avatar-version',diff:['  return {','    avatarUrl: avatar.url,','+   avatarVersion: avatar.updatedAt,','  }']},
  {title:'Testar troca entre dispositivos',repo:'atlas-web',glyph:'flask-conical',state:'live',task:'Reproduza a troca de imagem no celular com a web aberta.',report:'Reproduzi a falha no teste. Estou verificando a atualização em uma aba que já estava aberta.',file:'avatar.spec.ts',branch:'test/avatar-sync',diff:['+ await mobile.updateAvatar(photo)','+ await web.focus()','+ await expect(web.avatar).toHaveURL(','+   updatedPhotoUrl','+ )']},
  {title:'Validar o envio no celular',repo:'atlas-mobile',glyph:'phone',state:'done',task:'Descubra se o aplicativo envia a imagem nova e registra a resposta.',report:'O upload terminou com sucesso. A API devolveu o mesmo caminho para duas fotos diferentes. Podemos manter o cliente móvel como está.',file:'upload.ts',branch:'main',diff:['  const response = await upload(photo)','  setProfile(response.profile)','  return response.status']}
]
const status = {wait:['circle-alert','Aguardando você'],live:['loader-circle','Em andamento'],done:['circle-check','Concluído']}
const other = ['Plano de lançamento','Pesquisa de acessibilidade','Atalhos no editor','Integração com calendário','Métricas de retenção','Exportação de relatórios']
let route, openSide=false, collapsed=false, query='', filter='all', choice='', finished=false, removed='', kept=[], prompt=issue
let replies={}, drafts={}, overrides={}, timer, previousFocus
const active = () => !['new','deleted','archived','talk'].includes(route) && !route.startsWith('chat-')
const state = i => finished || (!i && choice) ? 'done' : jobs[i].state
const selected = i => overrides[i] ?? (automatic ? pool[i] : manager)
const badge = value => `<span class="state ${value}" data-ds="StatusIcon" data-ds-props="state=${value}" title="${status[value][1]}" aria-label="${status[value][1]}">${icon(status[value][0],value==='live'?'spin':'')}</span>`
const routes = [
  'new','talk','work','overview','context','settings','close','deleted','archived','complete',
  'agent-0','agent-1','agent-2','agent-3','diff-0','diff-1','diff-2','diff-3',
  'chat-0','chat-1','chat-2','chat-3','chat-4','chat-5'
]
const repos = ['all', ...new Set(jobs.map(j => j.repo))]
let textSlots = []
const textSlot = value => `data-text-slot="${textSlots.push(String(value)) - 1}"`
function applyTextSlots(root) {
  for (const el of root.querySelectorAll('[data-text-slot]')) {
    el.textContent = textSlots[Number(el.dataset.textSlot)] ?? ''
    el.removeAttribute('data-text-slot')
  }
  textSlots = []
}
const scene = () => location.hash.slice(1)
function go(id) {
  if(id==='overview' && route==='work' && !scene())filter='all'
  if (scene()===id) load()
  else location.hash=id
}
function load(){
  if (modal.open) modal.close()
  const requested = scene() || (matchMedia('(max-width: 860px)').matches?'work':'overview')
  const routeIndex = routes.indexOf(requested)
  const id = routeIndex >= 0 ? routes[routeIndex] : 'overview'
  route = id
  if (id==='complete'){finished=true; choice ||= 'Manter a anterior'}
  if (id==='deleted'||id==='archived') removed=id
  if (active()) removed=''
  openSide=false
  render()
  if(id==='settings') settings()
  if(id==='close') cleanup()
}
function notify(message){
  clearTimeout(timer)
  $('#notice').textContent=message
  timer=setTimeout(()=>$('#notice').textContent='',3300)
}
function sidebar(){
  const railItems = [['bell','Pendências','inbox'],['messages-square','Chats','chats'],['folder-tree','Workspaces','context'],['bot','Agentes','overview'],['calendar-clock','Rotinas','info']]
  const row=(label,id,glyph,meta)=>`<button class="conv ${(id==='overview'?active():route===id)?'is-selected':''}" data-ds="SidebarItem" data-action="${id}" aria-current="${(id==='overview'?active():route===id)}">${icon(glyph,'i-sm')}<span class="conv-title truncate">${escapeText(label)}</span><span class="meta">${meta}</span></button>`
  return `<nav class="nav ${collapsed?'is-collapsed':''} ${openSide?'opened':''}" aria-label="Conversas">
    <div class="rail" data-ds="Rail"><div class="rail-col">
    ${tool('side','Alternar barra lateral','panel-left-close','rail-btn')}<div class="rail-div"></div>
    <div class="rail-tabs" role="tablist" aria-label="Navegação">${railItems.map(([g,l,a],n)=>`<button data-ds="RailButton" role="tab" aria-selected="${n===1}" class="rail-btn ${n===1?'is-active':''}" aria-label="${l}" title="${l}" data-action="${a}">${icon(g)}</button>`).join('')}</div>
    <div class="rail-foot">${tool('reset','Reiniciar demonstração','activity','rail-btn is-small')}${tool('settings','Configurar Maestro','settings','rail-btn is-small')}${tool('info','Sobre o protótipo','circle-question-mark','rail-btn is-small')}</div></div></div>
    <div class="sb"><div class="sb-head" data-ds="SidebarHeader"><h2 class="sb-title">Chats</h2><div class="sb-actions">${tool('new','Novo chat','plus')}</div></div>
    <label class="find" data-ds="SearchField">${icon('search','i-sm')}<input aria-label="Filtrar chats" placeholder="Filtrar chats…"></label>
    <div class="sb-list">
    <section><h3>Fixados</h3>${row(other[0],'chat-0','pin','2d')}</section>
    ${removed?'':`<section><h3>${finished?'Concluídos':'Em andamento'}</h3>${row(title,'overview','wave',`<span class="counter">4</span>`)}</section>`}
    ${kept.length?'<section><h3>Mantidas</h3>'+kept.map(i=>row(jobs[i].title,'saved-'+i,jobs[i].glyph,'')).join('')+'</section>':''}
    <section><h3>Recentes</h3>${route==='new'?row('Novo chat','new','messages-square','agora'):''}
    ${replies.talk?row('Explorar uma ideia','talk','messages-square','agora'):''}
    ${other.slice(1).map((s,i)=>row(s,'chat-'+(i+1),'messages-square',['18m','2h','5h','1d','3d'][i])).join('')}</section>
    <small id="nothing" hidden>Nenhum chat encontrado.</small></div>
    <div class="foot">${button('new','Novo chat','plus','btn btn-outline btn-sm wide')}${button('reset','Reiniciar demonstração','','quiet wide')}</div></div></nav>`
}
function diagram(){
  return `<div class="map" data-ds="OrchestraMap">
   <div class="row map-head">${icon('wave')}<strong>Orquestra</strong><small>4 agentes em 3 workspaces</small>${tool('overview','Abrir Orquestra','panel-right')}</div>
   <div class="net">
    <button class="hub" data-action="settings" data-ds="MaestroNode">${icon('mark')}<span>Maestro<small>${models[manager]}</small></span></button>
    <svg class="links" viewBox="0 0 100 144" preserveAspectRatio="none" aria-hidden="true"><path d="M0 72H100 M0 72C55 72 35 24 76 24H100 M0 72C55 72 35 120 76 120H100"/></svg>
    <div class="nodes">${[0,1,3].map(i=>`<button data-action="repo-${i}" data-ds="WorkspaceNode" class="node row">${icon(jobs[i].glyph,'i-sm')}<code>${jobs[i].repo}</code><span class="grow"></span>${badge(state(i))}${i===0?badge(state(2)):''}</button>`).join('')}</div>
   </div></div>`
}
const user = value => `<div class="umsg" data-ds="UserMessage"><div class="bubble" ${textSlot(value)}></div></div>`
const assistant = value => `<div class="amsg" data-ds="AssistantMessage"><div class="prose">${value}</div></div>`
function decision(){
  return choice?`<div class="row ok">${icon('circle-check')}${choice}</div>`:
    `<div data-ds="AgentDecision" class="decision"><div class="row wait">${icon('circle-alert')}<strong>Decisão em atlas-web</strong></div>
    <p>Enquanto a nova foto carrega, qual imagem deve aparecer?</p>
    <div class="row wrap">${button('keep','Manter a anterior','','btn btn-default btn-sm') }${button('initials','Mostrar iniciais','','btn btn-outline btn-sm')}${route.startsWith('agent')?'':button('diff-0','Ver código','code-xml')}</div></div>`
}
function messages(){
  return `${user(prompt)}
    <details data-ds="ActivityLine"><summary>${icon('scan-search','i-sm')}Analisei 3 workspaces em 24s ${icon('chevron-down','i-xs')}</summary><p>Conferi o upload no celular, a resposta da API e a forma como a web carrega o avatar.</p></details>
    ${assistant('O celular enviou a foto nova, mas a API devolveu <strong>a mesma URL</strong>. Por isso o navegador usou a imagem antiga que estava no cache.')}
    ${user('Pode corrigir e testar nos dois dispositivos.')}
    ${assistant('Dividi o trabalho entre quatro agentes. A API vai informar a versão da foto e a web vai usá-la para atualizar a imagem só quando ela mudar.')}
    ${diagram()}
    ${finished?assistant('<strong>Correção verificada.</strong> Os testes passaram na web e no celular. Você já pode encerrar este grupo.'):choice?`${decision()}${assistant('Avisei o agente da web. Vamos conferir o resultado nos dois dispositivos.') }${button('complete','Simular conclusão dos testes','flask-conical','btn btn-outline btn-sm fit')}`:decision()}`
}
function composer(key){
  return `<div class="composer-wrap" data-ds="Composer"><form class="composer" data-key="${key}"><textarea rows="2" class="composer-input" aria-label="Mensagem" placeholder="${key.startsWith('job')?'Orientar este agente…':key==='root'?'Envie uma orientação ao Maestro…':'Converse ou peça uma tarefa…'}"></textarea>
   <div class="composer-bar"><div class="composer-left">
   ${key.startsWith('job')?button('model-'+key.at(-1),models[selected(+key.at(-1))]+icon('chevron-down','i-xs'),'bot','cchip','ComposerChip'):
    button('settings',`Maestro ${icon('chevron-down','i-xs')}`,'wave','cchip maestro','ComposerChip')+button('settings',models[manager]+icon('chevron-down','i-xs'),'','cchip','ComposerChip')}
   </div><button data-ds="SendButton" class="send is-ready" aria-label="Enviar" title="Enviar">${icon('arrow-up')}</button></div></form>
   <div class="composer-meta"><small>Simulação local</small><small>Enter para enviar</small></div></div>`
}
function newChat(){
 return `<div class="welcome" data-ds="EmptyState">${icon('mark')}<h1>O que vamos fazer hoje?</h1><p>Explore uma ideia ou deixe o Maestro coordenar agentes em vários workspaces.</p><div class="row wrap">${button('idea','Explorar uma ideia','lightbulb','btn btn-outline btn-sm')}${button('example','Investigar falha no avatar','scan-search','btn btn-outline btn-sm')}</div></div>`
}
function conversation(){
 const root=active(), key=root?'root':route, name=root?title:other[+route.split('-')[1]] || (route==='talk'?'Explorar uma ideia':'Novo chat')
 const body=root?messages():route==='new'?newChat():removed===route?`<div class="welcome" data-ds="EmptyState">${icon('circle-check')}<h1>Grupo ${removed==='deleted'?'excluído':'arquivado'}</h1><p>${5-kept.length} conversas na simulação. Os repositórios foram preservados.</p>${kept.length?`<p>Conversas mantidas · ${kept.map(i=>button('saved-'+i,jobs[i].title,jobs[i].glyph)).join('')}</p>`:''}${button('reset','Reiniciar demonstração','','btn btn-default btn-sm')}</div>`:`${route==='talk'?'':user('Vamos retomar o assunto de '+name.toLowerCase()+'?')+assistant('Podemos revisar o objetivo e decidir o que vale investigar primeiro.')}${historyFor(key)}${button('example','Testar o exemplo do avatar','wave','btn btn-outline btn-sm fit')}`
 return `<main class="chat"><header data-ds="ViewHeader" class="vh"><div class="vh-left">${tool('side','Ver chats','panel-left-close','btn ib-28 mobile')}<h1 class="vh-title truncate">${name}</h1></div>
 <div class="vh-right">${root?button(route==='work'?'overview':'toggle',`Orquestra <span class="counter">4</span>`,'wave','btn btn-ghost btn-sm')+tool('menu','Ações da conversa','ellipsis'):tool('new','Novo chat','plus')}</div></header>
 <div class="chat-scroll"><div class="msgs">${body}${root?historyFor('root'):''}</div></div>
 ${removed===route?button('new','Novo chat','plus'):composer(key)}</main>`
}
function historyFor(key){return (replies[key]||[]).map(([question,reply])=>user(question)+assistant(reply)).join('')}

function list(){
 const groups = [['wait','Aguardando você'],['live','Em andamento'],['done','Concluídos']]
 return `<div class="row between"><strong>Agentes</strong><select data-ds="Select" aria-label="Filtrar por workspace" id="filter">${[['all','Todos os workspaces'],...[0,1,3].map(i=>[jobs[i].repo,jobs[i].repo])].map(([v,t])=>`<option value="${v}" ${filter===v?'selected':''}>${t}</option>`).join('')}</select></div>
 ${groups.map(([s,label])=>{
 const rows=jobs.map((j,i)=>state(i)===s && (filter==='all'||j.repo===filter)?`<button class="agent row" data-ds="AgentRow" data-ds-props="status=${s}" data-action="agent-${i}">
 ${badge(s)}<span class="grow"><strong>${j.title}</strong><span class="row meta">${icon(j.glyph,'i-xs')}${j.repo} · ${models[selected(i)]}</span></span>${icon('chevron-right','i-sm')}</button>`:'').filter(Boolean)
 return rows.length?`<h3 class="${s}">${label} · ${rows.length}</h3><div class="group" data-ds="ListGroup">${rows.join('')}</div>`:''
 }).join('')}
 <h3>Alterações</h3>
 <div class="group" data-ds="ListGroup">${jobs.slice(0,3).map((j,i)=>`<button class="file row" data-ds="TurnChanges" data-action="diff-${i}">${icon('file-diff','i-sm')}<code class="grow">${j.file}</code><code class="done">+${j.diff.filter(l=>l.startsWith('+')).length}</code><code class="error">−${i?0:1}</code></button>`).join('')}</div>`
}
function context(){
 return `<strong>Contexto compartilhado</strong><h3>Objetivo</h3><p>Mostrar a foto de perfil mais recente em todos os dispositivos sem precisar recarregar a página.</p>
 <h3>Decisões</h3><p>Manter o caminho atual da imagem e adicionar a versão à URL.</p><p>${choice||'Pendente · Imagem durante o carregamento'}</p>
 <h3>Instruções para os agentes</h3><textarea id="instructions" aria-label="Instruções" rows="4" data-ds="Input"></textarea>
 ${button('save-notes','Salvar instruções','','btn btn-outline btn-sm')}
 <h3>Workspaces vinculados</h3>${[0,1,3].map(i=>button('repo-'+i,jobs[i].repo,'folder','btn btn-ghost wide')).join('')}`
}
const initialNotes='Preserve a compatibilidade com versões antigas do app. Rode os testes antes de concluir.'
let instructions=initialNotes
function detail(){
 const i=Number(route.at(-1)), j=jobs[i], diff=route.startsWith('diff')
 return `<div class="pane-scroll" data-ds="AgentDetail">
 <div class="row between">${button('overview','Orquestra','chevron-right','back btn btn-ghost btn-sm')}${tool('model-'+i,'Alterar modelo','settings')}</div>
 <h2>${j.title}</h2><div class="row meta">${badge(state(i))}${status[state(i)][1]} · ${models[selected(i)]}</div>
 <div class="row branch-info">${icon(j.glyph,'i-sm')}${j.repo} ${icon('git-branch','i-sm')}<code>${j.branch}</code></div>
 <div role="tablist" class="row switch" data-ds="SegmentedControl">${['Conversa',i===3?'Código':'Alterações'].map((label,n)=>`<button data-ds="DrawerTab" data-action="${n?'diff':'agent'}-${i}" role="tab" aria-selected="${!!n===diff}">${label}</button>`).join('')}</div>
 ${diff?`<div class="group" data-ds="CodeReview"><div class="row file">${icon('file-text')}<code>${j.file}</code></div><pre>${j.diff.map(l=>`<span class="${l.startsWith('+')?'added':l.startsWith('-')?'deleted':''}">${escapeText(l)}</span>`).join('')}</pre></div><p>${i===3?'Somente leitura · Arquivo original':'Comparação com a branch principal'}</p>`:
 `<h3>Maestro</h3>${user(j.task)}<h3>Agente · ${models[selected(i)]}</h3>
 ${assistant(finished&&i!==3?'Validação concluída. Os testes passaram nos dois dispositivos.':!i&&choice?'A versão agora faz parte da URL. Recebi a orientação para a transição.':j.report)}
 ${button('diff-'+i,j.file+icon('chevron-right','i-xs'),'file-diff','btn btn-outline btn-sm diff-link') }${historyFor('job'+i)}`}
 ${!i?decision():''}</div>${composer('job'+i)}`
}
function drawer(){
 const focus=/^(agent|diff)/.test(route)
 return `<aside class="drawer ${focus?'focused':''}" data-ds="Drawer" aria-label="Orquestra">
 <div class="drawer-bar"><div class="drawer-tabs" role="tablist" aria-label="Painel">
 ${[['overview','Orquestra','wave'],['context','Contexto','sticky-note']].map(([id,label,g])=>`<button data-ds="DrawerTab" class="dtab" data-action="${id}" role="tab" aria-selected="${id==='context'?route==='context':route!=='context'}">${icon(g,'i-sm')}${label}</button>`).join('')}</div>
 <div class="grow"></div>${tool('settings','Configurar Maestro','settings')}${tool('work','Fechar painel','x')}</div>
 ${focus?detail():`<div class="pane-scroll">${route==='context'?context():list()}</div>
 <div class="foot"><button class="config row" data-ds="MaestroControl" data-action="settings">${icon('mark')}<span class="grow"><strong>Maestro</strong><small>${automatic?'Modelo por tarefa':models[manager]+' para todos'}</small></span>${icon('settings')}</button>
 ${button('close','Encerrar grupo…','archive','btn btn-outline btn-sm wide')}</div>`}</aside>`
}
function render(){
 const scroll=$('.chat-scroll')?.scrollTop||0
 textSlots=[]
 app.innerHTML=sidebar()+conversation()+(active()&&route!=='work'?drawer():'')
 applyTextSlots(app)
 const searchInput=$('.find input')
 if(searchInput)searchInput.value=query
 for(const area of app.querySelectorAll('form.composer textarea'))area.value=drafts[area.form.dataset.key]||''
 const notes=$('#instructions')
 if(notes)notes.value=instructions
 filterChats()
 if(active()) $('.chat-scroll').scrollTop=scroll

}
function filterChats(){
 let found=0
 document.querySelectorAll('.sb-list section').forEach(section=>{
  for(const b of section.querySelectorAll('button')){
   b.hidden=!b.textContent.toLowerCase().includes(query.toLowerCase())
   if(!b.hidden)found++
  }
  section.hidden=!section.querySelector('button:not([hidden])')
 })
 $('#nothing').hidden=!!found
}
function dialog(title,body,footer=''){
 previousFocus=document.activeElement
 modal.innerHTML=`<div class="row between"><h2 id="dialog-title">${title}</h2>${tool('cancel','Fechar','x')}</div>${body}${footer?`<div class="row actions">${button('cancel','Cancelar')}${footer}</div>`:''}`
 applyTextSlots(modal)
 if(!modal.open)modal.showModal()
 const first=modal.querySelector('select, .actions button, .wide')
 if(first)first.focus()
}
function dismiss(){
 modal.close()
 if(['settings','close'].includes(route)) go('overview')
 else previousFocus?.focus()
}
const options=(id,value)=>`<select data-ds="Select" id="${id}">${models.map((name,n)=>`<option value="${n}" ${value===n?'selected':''}>${name}</option>`).join('')}</select>`
function settings(){
 dialog('Configurar Maestro',`<p>Escolha quem coordena o chat e como o Maestro distribui as tarefas.</p>
 <label class="setting">Gerente ${options('manager',manager)}</label>
 <label class="setting">Escolher modelo por tarefa<input id="auto" type="checkbox" ${automatic?'checked':''}></label>
 <div id="pool" data-ds="AgentPool" ${automatic?'':'hidden'}>${roles.map((role,i)=>`<label class="setting">${role} ${options('role'+i,pool[i])}</label>`).join('')}</div>
 <p>Na simulação, a mudança vale para o grupo atual. Escolhas individuais têm prioridade.</p>`,button('apply','Salvar configuração','','btn btn-default btn-sm'))
}
function cleanup(){
 dialog('Encerrar grupo',`<p>O chat principal e 4 conversas em 3 workspaces. Desmarque as conversas que deseja manter.</p>
 <div class="group">${jobs.map((j,i)=>`<label class="row pick"><input type="checkbox" value="${i}" checked><span>${j.title}<small>${j.repo}</small></span></label>`).join('')}</div>
 <p class="wait">${finished?'Os testes terminaram.':'Os agentes selecionados serão interrompidos.'} As alterações locais e os repositórios serão preservados.</p>
 <label class="row pick"><input type="radio" name="end" value="archived" checked>Arquivar conversas</label>
 <label class="row pick"><input type="radio" name="end" value="deleted">Excluir permanentemente</label>`,button('finish','Arquivar 5 conversas','','btn btn-default btn-sm'))
}
document.addEventListener('input',e=>{
 if(e.target.matches('.find input')){query=e.target.value;filterChats()}
 if(e.target.matches('form textarea'))drafts[e.target.form.dataset.key]=e.target.value
 if(e.target.id==='auto')$('#pool').hidden=!e.target.checked
 if(e.target.closest('.pick')){
  const count=1+modal.querySelectorAll('[type=checkbox]:checked').length
  const del=$('[name=end]:checked').value==='deleted'
  const confirm=$('[data-action=finish]')
  confirm.className='btn btn-sm '+(del?'btn-destructive':'btn-default')
  confirm.textContent=(del?'Excluir ':'Arquivar ')+count+(count===1?' conversa':' conversas')
 }
})
document.addEventListener('change',e=>{
 if(e.target.id==='filter'){const idx=repos.indexOf(e.target.value);filter=idx>=0?repos[idx]:'all';render();$('#filter').focus()}
})
function restart(){
 choice='';finished=false;filter='all';removed='';kept=[];prompt=issue;query='';replies={};drafts={};overrides={}
}
document.addEventListener('click',e=>{
 const target=e.target.closest('[data-action]')
 if(!target){
  if(openSide&&!e.target.closest('.nav')){openSide=false;render()}
  if(e.target===modal){
   const rect=modal.getBoundingClientRect()
   if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)dismiss()
  }
  return
 }
 const a=target.dataset.action
 if (openSide && !target.closest('.nav')){openSide=false;render();return}
 if(a==='cancel')return dismiss()
 if(a.startsWith('saved-')){
  const i=Number(a.at(-1)),j=jobs[i]
  return dialog(j.title,'<p>'+j.repo+' · '+models[selected(i)]+'</p>'+user(j.task)+assistant(j.report)+historyFor('job'+i)+'<p>'+j.file+'</p><pre>'+escapeText(j.diff.join('\n'))+'</pre>')
 }
 if(a==='menu')return dialog('Ações da conversa',button('settings','Configurar Maestro','settings','btn btn-ghost wide')+button('close','Encerrar grupo…','archive','btn btn-ghost wide'))
 if(a==='close')return cleanup()
 if(a==='settings')return settings()
 if(a==='info')return dialog('Demonstração da Orquestra','<p>Use o exemplo do avatar para explorar o chat e os agentes. As respostas são roteirizadas. Nada é enviado ou apagado fora desta página.</p>',button('reset','Reiniciar exemplo','','btn btn-default btn-sm'))
 if(a==='apply'){
  manager=+$('#manager').value;automatic=$('#auto').checked;pool=roles.map((r,i)=>+$('#role'+i).value)
  dismiss();render();return notify('Configuração salva na demonstração.')
 }
 if(a.startsWith('model-')){
  const i=+a.at(-1)
  return dialog('Modelo do agente',`<label class="setting">${roles[i]}${options('override',selected(i))}</label>`,button('override-'+i,'Aplicar','','btn btn-default btn-sm'))
 }
 if(a.startsWith('override-')){
  overrides[a.at(-1)]=+$('#override').value;dismiss();render();return notify('Modelo do agente atualizado.')
 }
 if(a==='finish'){
  kept=[...modal.querySelectorAll('[type=checkbox]:not(:checked)')].map(b=>+b.value)
  const end=$('[name=end]:checked').value==='deleted'?'deleted':'archived'; modal.close(); query=''; return go(end)
 }
 if(a==='save-notes'){instructions=$('#instructions').value;return notify('Instruções compartilhadas na simulação.')}
 if(a==='reset'){restart();manager=0;pool=[...defaults];automatic=true;instructions=initialNotes;return go(matchMedia('(max-width: 860px)').matches?'work':'overview')}
 if(a==='example'){restart();return go(matchMedia('(max-width: 860px)').matches?'work':'overview')}
 if(a==='idea'){drafts.new='Quero explorar uma ideia para o meu app.';render();return $('textarea').focus()}
 if(a==='new'){query='';return go('new')}
 if(a==='side'||a==='chats'){
  if(matchMedia('(max-width: 1100px)').matches)openSide=!openSide
  else collapsed=a==='chats'?false:!collapsed
  return render()
 }
 if(a==='keep'||a==='initials'){
  choice=a==='keep'?'Manter a anterior':'Mostrar iniciais'
  render();$('.chat-scroll').scrollTop=$('.chat-scroll').scrollHeight
  return notify('Orientação enviada ao agente da web na simulação.')
 }
 if(a.startsWith('repo-')){filter=jobs[a.at(-1)].repo;return go('overview')}
 if(a==='overview'||a==='inbox')filter='all'
 if((a==='overview'||a==='context'||a==='inbox')&&!active()&&removed)return notify('Reinicie a demonstração para rever o grupo.')
 if(a==='inbox')return go(choice?'overview':'agent-0')
 if(a==='toggle' && !document.querySelector('.drawer'))return go('overview')
 if(a==='toggle')return go('work')
 go(a)
})
document.addEventListener('submit',e=>{
 e.preventDefault()
 const key=e.target.dataset.key, value=e.target.querySelector('textarea').value.trim()
 if(!value)return notify('Escreva uma mensagem para enviar.')
 drafts[key]=''
 if(key==='new'&&/avatar|foto|investig|deleg|agent|corrig/i.test(value)){
  restart();prompt=value;return go('overview')
 }
 const k=key==='new'?'talk':key
 ;(replies[k]??=[]).push([value,k.startsWith('job')?'Recebi sua orientação nesta conversa de demonstração.':k==='root'?'Orientação registrada na simulação. Abra a Orquestra para acompanhar cada agente.':'Vamos explorar essa ideia. Para testar a delegação, abra o exemplo do avatar.'])
 if(key==='new')return go(k)
 render()
 const scroller=$(k.startsWith('job')?'.pane-scroll':'.chat-scroll')
 scroller.scrollTop=scroller.scrollHeight
})
modal.addEventListener('cancel',e=>{e.preventDefault();dismiss()})
document.addEventListener('keydown',e=>{
 if(e.key==='Enter'&&!e.shiftKey&&e.target.form&&e.target.matches('textarea')){e.preventDefault();e.target.form.requestSubmit()}
 if(e.key==='Escape'&&!modal.open){
  if(openSide){openSide=false;render()}
  else if(active())go(/^(agent|diff)/.test(route)?'overview':'work')
 }
})
window.addEventListener('hashchange',load)
load()
