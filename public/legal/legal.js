(function(){var L=window.NP_LEGAL||{};
function set(k,v){document.querySelectorAll('[data-l="'+k+'"]').forEach(function(e){e.textContent=v})}
if(L.company)set('company',L.company);
set('address',L.address?(' ('+L.address+')'):'');
if(L.governingLaw)set('law',L.governingLaw);
if(L.courts)set('courts',L.courts);
if(L.dataRegion)set('region',L.dataRegion);
var toc=document.querySelector('nav.toc');
if(toc){var hs=document.querySelectorAll('main h2[id]');toc.innerHTML='<b>Contents</b><ol>'+Array.prototype.map.call(hs,function(h){return '<li><a href="#'+h.id+'">'+h.textContent.replace(/^\d+\.\s*/,'')+'</a></li>'}).join('')+'</ol>'}
})();
