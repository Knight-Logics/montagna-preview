'use strict';
/* 2026-11-08 (Claude): the build adds ?v=<content hash> to this script's URL; motion.js and catalog.json reuse it so a
   publish never pairs new pages with a browser-cached old copy (Cloudflare serves scripts with max-age=14400). */
const ASSET_V=(()=>{try{return new URL(document.currentScript.src).search}catch(e){return ''}})();
document.documentElement.classList.add('js');
/* Motion wake (PageSpeed pass, 2026-10-28). The WebGL/canvas scenes (motion.js) and the decorative CSS loops
   start on the visitor's first interaction, or after the page has sat idle for IDLE_MS once it has loaded.
   Until then the hero shows its still frame, which is the same picture, so nothing jumps. Lighthouse never
   interacts, so its load trace measures the page itself rather than an endless animation. ?manual-clock,
   ?no-webgl and ?feature=N (trailer renderer, previews, screenshots) wake immediately. */
(()=>{const d=document.documentElement,EVENTS=['pointerdown','pointermove','keydown','wheel','touchstart','scroll'],IDLE_MS=6000;let woke=false;
const wake=()=>{if(woke)return;woke=true;EVENTS.forEach(e=>removeEventListener(e,wake,true));d.classList.add('motion-live');
 if(document.querySelector('[data-living-scene]')&&!document.querySelector('script[data-motion]')){const s=document.createElement('script');s.src='/motion.js'+ASSET_V;s.async=true;s.dataset.motion='';document.head.append(s);}
 document.dispatchEvent(new CustomEvent('montagna:wake'));};
window.MontagnaWake={get live(){return woke;},now:wake};
if(d.hasAttribute('data-manual-clock')||/[?&](manual-clock|no-webgl|feature=)/.test(location.search)){wake();return;}
EVENTS.forEach(e=>addEventListener(e,wake,{capture:true,passive:true}));
const later=()=>setTimeout(()=>(window.requestIdleCallback||(f=>f()))(wake,{timeout:1500}),IDLE_MS);
document.readyState==='complete'?later():addEventListener('load',later,{once:true});
// A pause click that lands before motion.js has arrived is remembered (motion.js reads the same key at start).
document.querySelectorAll('[data-scene-toggle]').forEach(b=>b.addEventListener('click',()=>{if(window.MontagnaScenes)return;const off=d.dataset.sceneMotion!=='paused';try{localStorage.setItem('montagna-motion',off?'off':'on');}catch{}d.dataset.sceneMotion=off?'paused':'playing';b.setAttribute('aria-pressed',String(off));const l=off?'Resume background animations':'Pause background animations';b.setAttribute('aria-label',l);b.title=l;b.innerHTML='<span aria-hidden="true">'+(off?'▶':'Ⅱ')+'</span>';}));
// Below-fold scene photographs wait until their section is near, even before motion.js has loaded.
const far=[...document.querySelectorAll('.living-scene.scene-defer')];
if(far.length&&'IntersectionObserver' in window){const io=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.remove('scene-defer');io.unobserve(e.target);}}),{rootMargin:'600px 0px'});far.forEach(n=>io.observe(n));}else far.forEach(n=>n.classList.remove('scene-defer'));})();
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const groups={wind:'The Wind Trilogy',scorpion:'The Scorpion Trilogy',thrillers:'Thrillers & Speculative Fiction'};
const escapeHtml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let catalog=[],saved=[];try{saved=JSON.parse(localStorage.getItem('montagna-reading-list')||'[]');if(!Array.isArray(saved))saved=[];saved=saved.filter(x=>typeof x==='string');}catch{saved=[];}
let toastTimer;function toast(message){const t=$('.toast');t.textContent=message;t.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.classList.remove('show'),3300);}
function updateSaved(){
 $$('[data-list-count]').forEach(x=>x.textContent=saved.length);
 $$('[data-save]').forEach(b=>{const yes=saved.includes(b.dataset.save);b.setAttribute('aria-pressed',String(yes));b.textContent=yes?'✓':'＋';b.setAttribute('aria-label',(yes?'Remove ':'Save ')+(catalog.find(x=>x.slug===b.dataset.save)?.title||'book')+(yes?' from':' to')+' your reading list');});
}
function persistSaved(){try{localStorage.setItem('montagna-reading-list',JSON.stringify(saved));}catch{toast('Browser storage is unavailable. This list will last for this visit.');}updateSaved();}
/* Anonymous button counts (2026-11-08, Claude). Every press of a Paperback/Hardback buy button and every book saved to the
   reading list is counted on this site's own server (POST /api/count, functions/api/count.js, Cloudflare D1 database
   "montagna-counts"): the book, the edition, where on the site, and the day. No cookie, no identifier and no IP address is
   stored, so it runs for every visitor and gives true totals (privacy page, "Anonymous button counts"). The optional
   Google/Clarity analytics (analytics.js) only see visitors who allow them. Placement values match analytics.js. */
const countPress=(()=>{
 const editions=new Map();
 try{const c=JSON.parse(document.getElementById('edition-catalog')?.textContent||'{}');for(const [slug,b] of Object.entries(c.books||{}))for(const ed of b.editions||[]){if(!ed.url)continue;try{const u=new URL(ed.url,location.origin);u.hash='';editions.set(u.href,[slug,ed.format]);}catch{}}}catch{}
 const where=el=>{if(el.closest('.guide-shelf'))return'shelf';if(el.closest('.search-results'))return'search';if(el.closest('.reading-list-grid'))return'reading-list';const p=location.pathname;if(p==='/')return'home';if(/^\/books\/[^/]+/.test(p))return'book';if(/^\/books\/?$/.test(p))return'books';if(/^\/audiobooks(\/|$)/.test(p))return'audiobooks';if(/^\/reviews\//.test(p))return'review';if(/^\/portfolio\//.test(p))return'portfolio';if(/^\/series\//.test(p))return'series';if(/^\/(collections|new-release)(\/|$)/.test(p))return'collections';if(/^\/(films|trailers)(\/|$)/.test(p))return'films';if(/^\/guides(\/|$)/.test(p))return'guides';return'other';};
 const live=['stephenfmontagnabooks.com','www.stephenfmontagnabooks.com'].includes(location.hostname);
 const send=(k,b,f,el)=>{if(!live)return;let test=false;try{test=localStorage.getItem('montagna-count-test')==='1';}catch{}
  const body=JSON.stringify({k,b,f:f||'',p:test?'test':where(el)});try{if(!(navigator.sendBeacon&&navigator.sendBeacon('/api/count',body)))fetch('/api/count',{method:'POST',body,keepalive:true}).catch(()=>{});}catch{}};
 const buy=e=>{if(e.type==='auxclick'?e.button!==1:e.button!==0)return;const a=e.target.closest?.('a[href]');if(!a)return;let u;try{u=new URL(a.href,location.origin);u.hash='';}catch{return;}const hit=editions.get(u.href);if(hit)send('buy',hit[0],hit[1],a);};
 document.addEventListener('click',buy,true);document.addEventListener('auxclick',buy,true);
 return send;
})();
// Ensure only one audiobook sample player plays at a time and count anonymous zero-PII sample plays (2026-12-25, Neon).
const countedAudio=new WeakSet();
document.addEventListener('play',e=>{const a=e.target;if(!a||a.tagName!=='AUDIO'||!a.classList.contains('audiobook-audio'))return;
 $$('audio.audiobook-audio').forEach(other=>{if(other!==a&&!other.paused)other.pause();});
 if(!countedAudio.has(a)&&a.dataset.audioSlug){countedAudio.add(a);countPress('audio',a.dataset.audioSlug,'',a);}},true);
document.addEventListener('click',e=>{const b=e.target.closest('[data-save]');if(!b)return;const slug=b.dataset.save;if(saved.includes(slug)){saved=saved.filter(s=>s!==slug);toast('Removed from your reading list.');}else{saved.push(slug);countPress('save',slug,'',b);toast('Saved to your reading list.');}persistSaved();renderReadingList();filterBooks();});
updateSaved();
const observer=new IntersectionObserver(entries=>{entries.forEach(e=>{if(e.isIntersecting){e.target.classList.add('visible');observer.unobserve(e.target);}});},{threshold:.06});
function observe(){ $$('.reveal').forEach(e=>observer.observe(e)); }observe();
const menu=$('.menu-toggle');menu?.addEventListener('click',()=>{const nav=$('.site-header nav');const yes=nav.classList.toggle('open');menu.setAttribute('aria-expanded',String(yes));menu.setAttribute('aria-label',yes?'Close navigation':'Open navigation');menu.textContent=yes?'✕':'☰';});
const reduced=matchMedia('(prefers-reduced-motion: reduce)');const hero=$('.hero-image');let scrollPending=false;
if(hero){addEventListener('scroll',()=>{if(reduced.matches||scrollPending)return;scrollPending=true;requestAnimationFrame(()=>{hero.style.transform=`translateY(${Math.min(scrollY*.16,160)}px)`;scrollPending=false;});},{passive:true});}
const searchDialog=$('#search-dialog'),searchInput=$('#global-search');
$$('[data-search-open]').forEach(b=>b.addEventListener('click',()=>{searchDialog.showModal();searchInput.focus();renderSearch();}));
$$('dialog [data-close]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));
$$('dialog').forEach(d=>{d.addEventListener('click',e=>{if(e.target!==d)return;const r=d.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)d.close();});});
addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();searchDialog.showModal();searchInput.focus();renderSearch();}});
function normalize(s){return s.toLowerCase().replace(/[’']/g,'').replace(/[^a-z0-9\s]/g,' ');}
function matches(b,q){const terms=normalize(q).split(/\s+/).filter(Boolean);const text=normalize(b.title+' '+groups[b.group]+' '+b.synopsis);return terms.every(t=>text.includes(t));}
function renderSearch(){const q=searchInput.value.trim();const results=catalog.filter(b=>!q||matches(b,q)).slice(0,q?21:6);$('.search-results').innerHTML=results.length?results.map(b=>{const book=editionCatalog.books[b.slug];const first=book&&book.editions.find(r=>r.url);const add=first?`<a class="search-add" href="${escapeHtml(first.url)}" target="_blank" rel="noopener">Buy · ${first.priceShownAtIngram===false?'IngramSpark':money(first.price)} ↗</a>`:'';return `<div class="search-result"><a href="/books/${b.slug}/"><img src="${b.cover}" width="45" height="67" alt="${escapeHtml(b.title)} book cover"><div><h3>${escapeHtml(b.title)}</h3><span>${groups[b.group]}${b.order?' / Book '+b.order:''}</span></div></a>${add}</div>`;}).join(''):'<p>No matching stories. Try a title, series, or theme.</p>';}
searchInput?.addEventListener('input',renderSearch);
const readFilter=()=>{const q=new URLSearchParams(location.search).get('collection');if(q)return q;const m=location.hash.match(/^#collection=([a-z]+)$/i);return m?m[1].toLowerCase():'all';};
let activeFilter=readFilter();
if(!['all','wind','scorpion','thrillers','saved'].includes(activeFilter))activeFilter='all';
const libraryInput=$('#library-search');
if(libraryInput){const q0=new URLSearchParams(location.search).get('q');if(q0)libraryInput.value=q0;} // /books/?q=samurai (search links, agents, SearchAction)
function filterBooks(){const grid=$('.catalog-grid');if(!grid)return;const q=libraryInput.value;let count=0;$$('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.filter===activeFilter)));$$('.book-card',grid).forEach(c=>{const b=catalog.find(x=>x.slug===c.dataset.book);if(!b)return;const yes=(activeFilter==='all'||(activeFilter==='saved'?saved.includes(b.slug):b.group===activeFilter))&&matches(b,q);c.hidden=!yes;if(yes)count++;});$('#result-count').textContent=`${count} ${count===1?'story':'stories'} to discover`;$('.empty-state').hidden=count>0;}
$$('[data-filter]').forEach(b=>b.addEventListener('click',()=>{activeFilter=b.dataset.filter;const u=new URL(location.href);u.searchParams.delete('collection');u.hash=activeFilter==='all'?'':'collection='+activeFilter;history.replaceState(null,'',u);filterBooks();}));
addEventListener('hashchange',()=>{activeFilter=readFilter();if(!['all','wind','scorpion','thrillers','saved'].includes(activeFilter))activeFilter='all';filterBooks();});
libraryInput?.addEventListener('input',filterBooks);
const originalOrder=$$('.catalog-grid .book-card').map(c=>c.dataset.book);
$('#sort-books')?.addEventListener('change',e=>{const grid=$('.catalog-grid');const cards=$$('.book-card',grid);cards.sort((a,b)=>e.target.value==='curated'?originalOrder.indexOf(a.dataset.book)-originalOrder.indexOf(b.dataset.book):(e.target.value==='za'?-1:1)*a.dataset.title.localeCompare(b.dataset.title));cards.forEach(c=>grid.append(c));});
$('[data-reset]')?.addEventListener('click',()=>{activeFilter='all';libraryInput.value='';history.replaceState(null,'',location.pathname);filterBooks();});
function readingCard(b){return `<article class="book-card reveal visible" data-book="${b.slug}"><div class="cover-stage"><a class="cover-link" href="/books/${b.slug}/"><img src="${b.cover}" alt="${escapeHtml(b.title)} book cover" width="600" height="900"></a><button type="button" class="save-book icon-button" data-save="${b.slug}" aria-label="Remove from reading list" aria-pressed="true">✓</button></div><div class="book-meta"><span class="eyebrow">${groups[b.group]}</span><h3><a href="/books/${b.slug}/">${escapeHtml(b.title)}</a></h3><a class="text-link" href="/books/${b.slug}/">Discover the story ↗</a>${buyBox(b.slug,false)}</div></article>`;}
function renderReadingList(){const grid=$('.reading-list-grid');if(!grid)return;const list=saved.map(slug=>catalog.find(b=>b.slug===slug)).filter(Boolean);grid.innerHTML=list.map(readingCard).join('');$('.reading-empty').hidden=list.length>0;updateSaved();}
$('[data-clear-list]')?.addEventListener('click',()=>{saved=[];persistSaved();toast('Your reading list has been cleared.');});
const videoDialog=$('#video-dialog');
document.addEventListener('click',e=>{const b=e.target.closest('[data-trailer]');if(!b)return;const id=b.dataset.trailer;if(!/^[\w-]{11}$/.test(id))return;if(b.dataset.bookSlug)countPress('trailer',b.dataset.bookSlug,'',b);$('#video-title').textContent=b.dataset.title+' — trailer';const wrap=$('#video-container');wrap.replaceChildren();const iframe=document.createElement('iframe');iframe.src=`https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1&playsinline=1&autoplay=1`;iframe.title=b.dataset.title+' book trailer';iframe.allow='autoplay; encrypted-media; picture-in-picture; fullscreen';iframe.allowFullscreen=true;iframe.referrerPolicy='strict-origin-when-cross-origin';wrap.append(iframe);videoDialog.showModal();});
videoDialog?.addEventListener('close',()=>$('#video-container').replaceChildren());
$('#enquiry-form')?.addEventListener('submit',async e=>{e.preventDefault();const form=e.target;const status=$('#form-status');const endpoint=(form.dataset.formspree||'').trim();const mailto=(form.dataset.mailto||'').trim();if(!endpoint&&mailto){const d=new FormData(form);if(d.get('_gotcha'))return;const subject='Message for Stephen Francis Montagna — '+(d.get('topic')||'');const body=(d.get('message')||'')+'\n\n'+(d.get('name')||'')+'\n'+(d.get('email')||'');location.href='mailto:'+mailto+'?subject='+encodeURIComponent(subject)+'&body='+encodeURIComponent(body);status.textContent='Your email app should open with the message ready to send. If it does not, write to '+mailto+'.';return;}if(!endpoint){status.textContent='The form is not connected yet, so nothing was sent.';toast('Nothing was sent: the form is not connected yet.');return;}const button=form.querySelector('button[type=submit]');button.disabled=true;status.textContent='Sending…';try{const res=await fetch(endpoint,{method:'POST',headers:{Accept:'application/json'},body:new FormData(form)});if(!res.ok)throw Error('send failed');form.reset();status.textContent='Your message is on its way.';toast('Message sent.');}catch{status.textContent='The message could not be sent. Please try again in a moment.';toast('The message could not be sent.');}finally{button.disabled=false;}});
document.addEventListener('click',e=>{const b=e.target.closest('[data-retail]');if(!b)return;const dialog=document.createElement('dialog');dialog.setAttribute('aria-label','Edition purchase links');const book=catalog.find(x=>x.slug===b.dataset.retail);dialog.innerHTML='<div class="dialog-top"><span class="eyebrow">FIND YOUR EDITION</span><button type="button" class="icon-button" aria-label="Close edition information">✕</button></div>';const p=document.createElement('p');p.className='retailer-notice';const links=book?.verifiedRetailLinks||[];p.textContent=links.length?'Choose an IngramSpark listing for '+book.title+'. The title has been checked against the retailer’s public page. Please confirm the binding, ISBN, price, and availability with the retailer before purchase. Retailer links open in a new tab.':'The edition links for this title need to be corrected before launch. The book’s story and collection remain available here. Ask the author for the current purchase destination.';dialog.append(p);links.forEach((item,i)=>{const row=document.createElement('div');row.className='retailer-row';const a=document.createElement('a');a.href=item.url;a.target='_blank';a.rel='noopener noreferrer';a.textContent='IngramSpark · '+book.title+' · listing '+(i+1)+' ↗';row.append(a);dialog.append(row);});if(!links.length){const a=document.createElement('a');a.href='/contact/';a.className='text-link';a.textContent='Prepare a reader enquiry ↗';dialog.append(a);}document.body.append(dialog);dialog.querySelector('button').addEventListener('click',()=>dialog.close());dialog.addEventListener('close',()=>dialog.remove());dialog.showModal();});
fetch('/catalog.json'+ASSET_V).then(r=>{if(!r.ok)throw Error('Catalog unavailable');return r.json();}).then(data=>{catalog=data;saved=saved.filter(s=>catalog.some(b=>b.slug===s));updateSaved();filterBooks();renderReadingList();if(searchDialog.open)renderSearch();}).catch(()=>{toast('Book search could not load. All book pages remain available.');});

let editionCatalog={books:{}};
try{editionCatalog=JSON.parse($('#edition-catalog')?.textContent||'{"books":{}}');}catch{editionCatalog={books:{}};}
const CART_KEY='montagna-cart-v1';
const ORDER_KEY='montagna-orders';
const SHOW_ORDER='montagna-show-order';
let buySeq=0;
const money=cents=>(cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
function readCart(){try{const data=JSON.parse(localStorage.getItem(CART_KEY)||'[]');return Array.isArray(data)?data.filter(row=>row&&edition(row.slug,row.format)).map(row=>({slug:row.slug,format:row.format,qty:Math.min(20,Math.max(1,Math.floor(Number(row.qty)||1)))})):[]}catch{return[];}}
function writeCart(items){try{localStorage.setItem(CART_KEY,JSON.stringify(items));}catch{toast('Browser storage is unavailable. This cart will last for this visit.');}paintCart();return items;}
function edition(slug,format){return editionCatalog.books[slug]?.editions.find(row=>row.format===format);}
function bookOf(slug){return editionCatalog.books[slug];}
function cartCount(){return readCart().reduce((sum,row)=>sum+row.qty,0);}
function cartTotal(items){return items.reduce((sum,row)=>sum+edition(row.slug,row.format).price*row.qty,0);}
function addEdition(slug,format,increment){const book=bookOf(slug);const row=edition(slug,format);if(!book||!row)return null;const items=readCart();const found=items.find(item=>item.slug===slug&&item.format===format);if(found){if(increment)found.qty=Math.min(20,found.qty+1);}else items.push({slug,format,qty:1});writeCart(items);return book.title+' · '+row.label;}
function buyBox(slug,dark){const book=bookOf(slug);const tone=dark?' on-dark':'';if(!book)return `<p class="buy-box buy-pending${tone}">This title is being added to IngramSpark. Its editions will be listed here.</p>`;const ab=book.audiobook;const audioTile=ab?`<a class="buy-format buy-link buy-audio" href="${escapeHtml(ab.url)}" data-audiobook="${escapeHtml(ab.slug)}"><span>Full-Cast Audiobook Series</span><b>${escapeHtml(ab.directUrl&&ab.priceLabel?ab.priceLabel:`${ab.episodes}-Episode Audio · ${ab.hours}`)}</b><em>${ab.directUrl?'Buy &amp; Stream Direct':'Listen Free Samples'} <span aria-hidden="true">↗</span></em><span class="sr-only"> — ${escapeHtml(book.title)} full-cast AI-narrated audiobook series</span></a>`:'';const tiles=book.editions.map(row=>{const shown=row.priceShownAtIngram!==false;const struck=shown&&row.list&&row.list>row.price?`<s>${money(row.list)}</s> `:'';const price=shown?struck+money(row.price):'Price at IngramSpark';return row.url?`<a class="buy-format buy-link" href="${escapeHtml(row.url)}" target="_blank" rel="noopener" data-ingram="${row.format}"><span>${escapeHtml(row.label)}</span><b>${price}</b><em>Buy at IngramSpark <span aria-hidden="true">↗</span></em><span class="sr-only"> — ${escapeHtml(book.title)}, opens in a new tab</span></a>`:`<div class="buy-format is-pending"><span>${escapeHtml(row.label)}</span><b>${price}</b><em>Order with ISBN ${escapeHtml(row.isbn).replace(/-/g,'\u2011')}</em></div>`;}).join('')+audioTile;const all=book.editions.every(r=>r.url);const audioNote=ab?` Free audio samples for all ${ab.episodes} episodes play directly on this site.`:'';return `<div class="buy-box${tone}" data-slug="${slug}"><div class="buy-formats" role="group" aria-label="Editions of ${escapeHtml(book.title)}">${tiles}</div><p class="buy-note">Direct edition pricing — US fulfillment printed, sold &amp; shipped by IngramSpark (shipping &amp; tax calculated at checkout; ${all?'damaged or misprinted copies handled by IngramSpark':'any bookshop can order an edition by its ISBN'}).${audioNote}</p></div>`;}
function lineHtml(row){const book=bookOf(row.slug);const item=edition(row.slug,row.format);const key=row.slug+'|'+row.format;return `<article class="cart-line"><img src="${book.cover}" alt="${escapeHtml(book.title)} book cover" width="64" height="96"><div><h3>${escapeHtml(book.title)}</h3><p>${escapeHtml(item.label)} · ${money(item.price)}</p><div class="cart-qty"><button type="button" data-qty="-1" data-key="${key}" aria-label="Decrease quantity" ${row.qty<=1?'disabled':''}>−</button><span>${row.qty}</span><button type="button" data-qty="1" data-key="${key}" aria-label="Increase quantity">+</button><button type="button" class="cart-remove" data-remove data-key="${key}">Remove</button></div></div><b>${money(item.price*row.qty)}</b></article>`;}
function cartFoot(items){if(!items.length)return '';return `<div class="cart-foot"><div class="cart-total"><span>SUBTOTAL</span>${money(cartTotal(items))}</div><div><a class="button dark" href="/checkout/">Checkout</a></div><p class="micro">Shipping is added when payment is connected. Nothing is charged on this preview.</p></div>`;}
function paintCart(){const items=readCart();$$('[data-cart-count]').forEach(node=>{node.textContent=String(cartCount());});const body=$('[data-cart-body]');if(body)body.innerHTML=items.length?items.map(lineHtml).join('')+cartFoot(items):'<div class="cart-empty"><h2>Your cart is empty.</h2><p>Choose a paperback or a hardback from any book.</p><a class="button dark" href="/books/">Browse the books</a></div>';const page=$('[data-cart-page]');if(page)page.innerHTML=items.length?`<div class="cart-page-layout"><div>${items.map(lineHtml).join('')}</div><aside class="cart-summary"><p class="eyebrow">ORDER</p><div class="cart-total"><span>SUBTOTAL</span>${money(cartTotal(items))}</div><p class="micro">These are the prices on the author’s current IngramSpark listings. Shipping is not added yet.</p><a class="button dark" href="/checkout/">Checkout</a></aside></div>`:'<div class="cart-empty"><h2>Your cart is empty.</h2><p>The books you choose will wait here.</p><a class="button dark" href="/books/">Browse the books</a></div>';renderCheckout();}
function selection(node){const box=node.closest('.buy-box');return {slug:(box&&box.dataset.slug)||node.dataset.slug,format:(box&&box.querySelector('input:checked')?.value)||node.dataset.format};}
function openCart(){const dialog=$('#cart-dialog');if(!dialog)return;paintCart();if(!dialog.open)dialog.showModal();}
function syncFeatured(slug){const slot=$('[data-feat-buy]');if(!slot||!slug)return;slot.innerHTML=buyBox(slug,true);}
window.MontagnaShop={syncFeatured};
document.addEventListener('click',e=>{const opener=e.target.closest('[data-cart-open]');if(opener){e.preventDefault();openCart();return;}const add=e.target.closest('[data-add],[data-now]');if(add){const chosen=selection(add);const label=addEdition(chosen.slug,chosen.format,add.hasAttribute('data-add'));if(!label)return;if(add.hasAttribute('data-now')){location.href='/checkout/';return;}toast(label+' added to your cart.');openCart();return;}const qty=e.target.closest('[data-qty]');if(qty){const [slug,format]=(qty.dataset.key||'').split('|');const items=readCart();const row=items.find(item=>item.slug===slug&&item.format===format);if(!row)return;row.qty=Math.min(20,Math.max(1,row.qty+Number(qty.dataset.qty)));writeCart(items);return;}const remove=e.target.closest('[data-remove]');if(remove){const [slug,format]=(remove.dataset.key||'').split('|');writeCart(readCart().filter(item=>!(item.slug===slug&&item.format===format)));}});
function field(id,label,name,type){return `<label for="${id}">${label}</label><input id="${id}" name="${name}" type="${type||'text'}" required autocomplete="${name}">`;}
function renderCheckout(){const root=$('[data-checkout-root]');if(!root)return;const held=sessionStorage.getItem(SHOW_ORDER);const orders=JSON.parse(localStorage.getItem(ORDER_KEY)||'[]');const shown=held&&orders.find(order=>order.id===held);const items=readCart();if($('#checkout-form')&&items.length){const aside=root.querySelector('.cart-summary');if(aside)aside.innerHTML=`<p class="eyebrow">YOUR BOOKS</p>${items.map(lineHtml).join('')}<div class="cart-total"><span>SUBTOTAL</span>${money(cartTotal(items))}</div><p class="micro">Shipping is calculated when payment is connected.</p>`;return;}if(shown&&!items.length){root.innerHTML=`<div class="order-held"><p class="eyebrow">HELD IN THIS BROWSER</p><h2>Nothing was charged.</h2><p>Order ${escapeHtml(shown.id)} is saved on this device only. Online payment is not open yet, so no card was taken and the order was not sent.</p>${shown.items.map(lineHtml).join('')}<div class="cart-foot"><div class="cart-total"><span>SUBTOTAL</span>${money(shown.total)}</div><p class="micro">Ship to ${escapeHtml(shown.ship.name)}, ${escapeHtml(shown.ship.city)}.</p></div><a class="button dark" href="/books/" data-clear-held>Back to the books</a></div>`;return;}if(!items.length){root.innerHTML='<div class="cart-empty"><h2>Your cart is empty.</h2><p>Choose a book before checkout.</p><a class="button dark" href="/books/">Browse the books</a></div>';return;}root.innerHTML=`<div class="checkout-layout"><form class="checkout-card" id="checkout-form"><p class="eyebrow">SHIPPING</p><h2>Where should they go?</h2>${field('ship-name','Name','name')}${field('ship-email','Email','email','email')}${field('ship-line1','Address','address-line1')}<label for="ship-line2">Address line 2</label><input id="ship-line2" name="address-line2" autocomplete="address-line2"><div class="row-2">${field('ship-city','City','address-level2')}${field('ship-region','State','address-level1')}</div><div class="row-2">${field('ship-postal','Postal code','postal-code')}<label for="ship-country">Country</label><select id="ship-country" name="country"><option selected>United States</option><option>Canada</option><option>United Kingdom</option><option>Somewhere else</option></select></div><button class="button dark" type="submit">Place order</button><p class="micro">Online payment is not open yet. Placing this order does not charge a card or send it anywhere.</p></form><aside class="cart-summary"><p class="eyebrow">YOUR BOOKS</p>${items.map(lineHtml).join('')}<div class="cart-total"><span>SUBTOTAL</span>${money(cartTotal(items))}</div><p class="micro">Shipping is calculated when payment is connected.</p></aside></div>`;}
document.addEventListener('submit',e=>{if(e.target.id!=='checkout-form')return;e.preventDefault();const items=readCart();if(!items.length)return;const data=Object.fromEntries(new FormData(e.target));const order={id:'SFM-'+Date.now().toString(36).toUpperCase(),items,total:cartTotal(items),ship:{name:data.name||'',email:data.email||'',line1:data['address-line1']||'',line2:data['address-line2']||'',city:data['address-level2']||'',region:data['address-level1']||'',postal:data['postal-code']||'',country:data.country||''},placed:new Date().toISOString()};const orders=JSON.parse(localStorage.getItem(ORDER_KEY)||'[]');orders.push(order);localStorage.setItem(ORDER_KEY,JSON.stringify(orders));sessionStorage.setItem(SHOW_ORDER,order.id);writeCart([]);});
document.addEventListener('click',e=>{if(!e.target.closest('[data-clear-held]'))return;sessionStorage.removeItem(SHOW_ORDER);});
paintCart();

/* WebMCP (agent tools, 2026-10-28). Browsers that expose navigator.modelContext get three read-only tools
   backed by /catalog.json. Nothing here changes the page, the reading list or the cart. */
(()=>{const mc=document.modelContext||navigator.modelContext;if(!mc||!mc.registerTool)return;
const SERIES={wind:['birth-of-wind','the-wind-s-breathe','night-wind'],scorpion:['eagle-s-talon','the-scorpion-sting','daughter-of-the-scorpion']};
const NAMES={wind:'The Wind Trilogy',scorpion:'The Scorpion Trilogy',thrillers:'Thrillers & Speculative Fiction'};
let data=null;const load=async()=>data||(data=await fetch('/catalog.json'+ASSET_V).then(r=>r.json()));
const abs=p=>new URL(p,location.href).href;
const card=b=>({title:b.title,slug:b.slug,url:abs('/books/'+b.slug+'/'),series:NAMES[b.group],order:b.order||null,tagline:b.tagline||'',cover:abs(b.cover)});
const text=o=>JSON.stringify(o);
const norm=s=>String(s||'').toLowerCase().replace(/[’']/g,'').replace(/[^a-z0-9 ]+/g,' ').trim();
const find=async k=>{const c=await load();const n=norm(k);return c.find(b=>b.slug===k||norm(b.title)===n)||c.find(b=>norm(b.title).includes(n));};
const tools=[
 {name:'search_books',description:'Search the 21 novels by Stephen Francis Montagna by title, theme, setting or genre (for example "samurai", "Iran", "time travel"). Returns matching books with their page URLs.',
  inputSchema:{type:'object',properties:{query:{type:'string',description:'Words to look for in titles, taglines and synopses.'},series:{type:'string',enum:['wind','scorpion','thrillers'],description:'Optional shelf: wind (historical fantasy), scorpion (military thriller trilogy) or thrillers (standalone thrillers and speculative fiction).'}},required:['query']},
  execute:async({query,series})=>{const c=await load();const terms=norm(query).split(/\s+/).filter(Boolean);
   const hits=c.filter(b=>(!series||b.group===series)&&terms.every(t=>norm(b.title+' '+NAMES[b.group]+' '+(b.tagline||'')+' '+b.synopsis).includes(t)));return text({count:hits.length,books:hits.map(card)});}},
 {name:'get_book_details',description:'Full details of one Stephen Francis Montagna novel: synopsis, the author’s published description, series and position, trailer, and page URL.',
  inputSchema:{type:'object',properties:{book:{type:'string',description:'The book title or its slug (for example "birth-of-wind").'}},required:['book']},
  execute:async({book})=>{const b=await find(book);if(!b)return text({error:'No book with that title. Use search_books first.'});
   return text({...card(b),synopsis:b.synopsis,publishedDescription:b.sourceSynopsis||null,trailer:b.trailer?'https://www.youtube.com/watch?v='+b.trailer:(b.trailerFile?new URL(b.trailerFile,location.href).href:null),readingOrderUrl:SERIES[b.group]?abs('/series/'+b.group+'/'):null});}},
 {name:'get_reading_order',description:'The reading order of a Stephen Francis Montagna trilogy. Wind is a confirmed order; for Scorpion, Eagle’s Talon is book one and the rest is the suggested path pending the author’s confirmation.',
  inputSchema:{type:'object',properties:{series:{type:'string',enum:['wind','scorpion'],description:'wind = The Wind Trilogy, scorpion = The Scorpion Trilogy.'}},required:['series']},
  execute:async({series})=>{const c=await load();const list=(SERIES[series]||[]).map(s=>card(c.find(b=>b.slug===s)));return text({series:NAMES[series],confirmed:series==='wind',books:list,guide:abs('/series/'+series+'/')});}}
];
tools.forEach(t=>{t.annotations={readOnlyHint:true};try{Promise.resolve(mc.registerTool(t)).catch(()=>{});}catch(e){}});})();

// Screening-room & book-page trailers: swap the facade for YouTube's privacy-enhanced player on click (PageSpeed, 2026-10-28; updated 2026-12-04).
document.addEventListener('click',e=>{const f=e.target.closest&&e.target.closest('.yt-facade');if(!f)return;if(f.dataset.bookSlug)countPress('trailer',f.dataset.bookSlug,'',f);const i=document.createElement('iframe');
i.src='https://www.youtube-nocookie.com/embed/'+f.dataset.yt+'?rel=0&modestbranding=1&playsinline=1&autoplay=1';i.title=f.dataset.ytTitle||'Trailer';
i.allow='autoplay; encrypted-media; picture-in-picture; fullscreen';i.allowFullscreen=true;i.referrerPolicy='strict-origin-when-cross-origin';f.replaceWith(i);i.focus();});
// Screening-room "Play the trailer" links scroll into view and immediately trigger the facade (2026-12-04, Neon).
document.addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('[data-play-target]');if(!a)return;const box=document.getElementById(a.dataset.playTarget);if(!box)return;e.preventDefault();box.scrollIntoView({behavior:reduced.matches?'auto':'smooth',block:'center'});const f=box.querySelector('.yt-facade');if(f){f.click();}else{const v=box.querySelector('video');if(v)v.play().catch(()=>{});}});
// Screening-room category filters (2026-12-04, Neon).
(()=>{const tabs=$$('[data-film-filter]');if(!tabs.length)return;const rows=$$('.film-list .film-row[data-group]');const out=$('#film-result-count');
 const apply=g=>{let n=0;tabs.forEach(t=>t.setAttribute('aria-pressed',String(t.dataset.filmFilter===g)));rows.forEach(r=>{const ok=g==='all'||r.dataset.group===g;r.hidden=!ok;if(ok)n++;});if(out)out.textContent=`${n} ${n===1?'trailer':'trailers'} shown`;};
 tabs.forEach(t=>t.addEventListener('click',()=>apply(t.dataset.filmFilter)));})();

/* Header readability (2026-11-07, Claude): the fixed header is translucent over the hero; once the page scrolls onto the
   cream sections it turns solid so body text no longer shows through it. */
(()=>{const d=document.documentElement;let pending=false;const set=()=>{pending=false;d.classList.toggle('header-solid',scrollY>40);};set();
addEventListener('scroll',()=>{if(!pending){pending=true;requestAnimationFrame(set);}},{passive:true});})();

/* Reader's-guide book panel (2026-11-07, Claude; Nick: fill the empty space beside the guide with books and keep a buy
   button in reach). The first book is in the HTML (scripts/shop.py shelf); with data-shelf="rotate" this cycles through
   data-pool every 7 s using the edition catalog already on the page. It pauses on hover or focus, while the tab is hidden,
   when the visitor pauses it or the site's background motion, and never auto-advances under prefers-reduced-motion. */
(()=>{const box=$('.guide-shelf[data-shelf="rotate"]');if(!box)return;const d=document.documentElement,reduced=matchMedia('(prefers-reduced-motion: reduce)');
const pool=(box.dataset.pool||'').split(',').filter(s=>bookOf(s));if(pool.length<2)return;
const stage=$('.shelf-stage',box),count=$('.shelf-count',box),toggle=$('.shelf-toggle',box);$('.shelf-controls',box).hidden=false;
const shelfCard=slug=>{const b=bookOf(slug);const link=`/books/${slug}/`;
return `<div class="shelf-card" data-slug="${slug}"><div class="shelf-head"><div class="shelf-cover"><a class="shelf-cover-link" href="${link}" tabindex="-1" aria-hidden="true"><img src="${escapeHtml(b.cover)}" alt="${escapeHtml(b.title)} book cover" width="480" height="720" decoding="async"></a></div><div class="shelf-text"><p class="shelf-kicker">${escapeHtml(b.collection||'')}</p><p class="shelf-title"><a href="${link}">${escapeHtml(b.title)}</a></p><p class="shelf-tagline">${escapeHtml(b.tagline||'')}</p></div></div>${buyBox(slug)}</div>`;};
let i=0,timer=null,stopped=false,hold=false;
const still=()=>reduced.matches||d.dataset.sceneMotion==='paused';
const show=(n,manual)=>{i=(n+pool.length)%pool.length;stage.setAttribute('aria-live',manual?'polite':'off');stage.classList.add('is-turning');
setTimeout(()=>{stage.innerHTML=shelfCard(pool[i]);count.textContent=`${i+1} / ${pool.length}`;stage.classList.remove('is-turning');},220);};
const run=()=>{clearInterval(timer);timer=null;if(!stopped&&!hold&&!still()&&!document.hidden)timer=setInterval(()=>show(i+1,false),7000);};
const preload=()=>pool.forEach(s=>{const im=new Image();im.decoding='async';im.src=bookOf(s).cover;});
$('.shelf-prev',box).addEventListener('click',()=>{show(i-1,true);run();});
$('.shelf-next',box).addEventListener('click',()=>{show(i+1,true);run();});
toggle.addEventListener('click',()=>{stopped=!stopped;toggle.setAttribute('aria-pressed',String(stopped));
toggle.setAttribute('aria-label',stopped?'Play the book rotation':'Pause the book rotation');toggle.firstElementChild.textContent=stopped?'▶':'Ⅱ';run();});
box.addEventListener('mouseenter',()=>{hold=true;run();});box.addEventListener('mouseleave',()=>{hold=false;run();});
box.addEventListener('focusin',()=>{hold=true;run();});box.addEventListener('focusout',e=>{if(!box.contains(e.relatedTarget)){hold=false;run();}});
document.addEventListener('visibilitychange',run);reduced.addEventListener?.('change',run);
new MutationObserver(run).observe(d,{attributes:true,attributeFilter:['data-scene-motion']});
const io=new IntersectionObserver(es=>{if(es.some(e=>e.isIntersecting)){io.disconnect();preload();run();}},{rootMargin:'200px'});io.observe(box);
})();
