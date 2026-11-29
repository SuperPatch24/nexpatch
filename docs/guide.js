// Builds the contents list from the section headings and highlights the section being read.
(function () {
  var secs = [].slice.call(document.querySelectorAll('main section[id]'));
  var html = secs.map(function (s) { var h = s.querySelector('h2'); return '<li><a href="#' + s.id + '">' + (h ? h.textContent : s.id) + '</a></li>'; }).join('');
  ['toc', 'tocm'].forEach(function (id) { var el = document.getElementById(id); if (el) el.innerHTML = html; });
  var links = [].slice.call(document.querySelectorAll('#toc a'));
  if (!('IntersectionObserver' in window)) return;
  var io = new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (e.isIntersecting) links.forEach(function (a) { a.setAttribute('aria-current', String(a.getAttribute('href') === '#' + e.target.id)); }); });
  }, { rootMargin: '-10% 0px -80% 0px' });
  secs.forEach(function (s) { io.observe(s); });
})();
