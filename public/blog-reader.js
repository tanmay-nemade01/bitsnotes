(function () {
  var cleanupFns = [];

  function slugifyHeading(text, usedIds) {
    var base = String(text || '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section';
    var id = base;
    var n = 2;
    while (usedIds.has(id)) {
      id = base + '-' + n;
      n++;
    }
    usedIds.add(id);
    return id;
  }

  function cleanup() {
    while (cleanupFns.length > 0) {
      try { cleanupFns.pop()(); } catch (e) {}
    }
  }

  function wrapTablesAndDiagrams(prose) {
    var tables = Array.prototype.slice.call(prose.querySelectorAll('table'));
    tables.forEach(function (table) {
      if (table.closest('.blog-table-wrap')) return;
      var wrap = document.createElement('div');
      wrap.className = 'blog-table-wrap';
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    var svgs = Array.prototype.slice.call(prose.querySelectorAll('figure.blog-diagram > svg'));
    svgs.forEach(function (svg) {
      var canvas = document.createElement('div');
      canvas.className = 'blog-diagram__canvas';
      var fig = svg.parentNode;
      fig.insertBefore(canvas, svg);
      canvas.appendChild(svg);

      var hint = document.createElement('div');
      hint.className = 'blog-diagram__scroll-hint';
      hint.setAttribute('aria-hidden', 'true');
      hint.textContent = 'Scroll diagram →';
      if (canvas.nextSibling) {
        fig.insertBefore(hint, canvas.nextSibling);
      } else {
        fig.appendChild(hint);
      }
    });
  }

  function initBlogReader() {
    cleanup();

    var prose = document.querySelector('.blog-prose');
    if (!prose) return;

    wrapTablesAndDiagrams(prose);

    // 1. Build TOC from h2 & h3 headings
    var tocNav = document.getElementById('blog-toc-nav');
    var tocList = document.getElementById('blog-toc-list');
    var headings = Array.prototype.slice.call(prose.querySelectorAll('h2, h3'));
    var usedIds = new Set();
    headings.forEach(function (h) {
      if (h.id) usedIds.add(h.id);
    });

    var headingParents = {};
    var lastH2Id = '';
    headings.forEach(function (h) {
      if (!h.id) {
        h.id = slugifyHeading(h.textContent, usedIds);
      }
      if (h.tagName === 'H2') {
        lastH2Id = h.id;
        headingParents[h.id] = h.id;
      } else if (lastH2Id) {
        headingParents[h.id] = lastH2Id;
      } else {
        headingParents[h.id] = h.id;
      }
    });

    var tocLinksById = {};
    var noteCards = Array.prototype.slice.call(
      document.querySelectorAll('.blog-sidebar-note-card[data-section-id]')
    );
    var activeHeadingId = '';

    function setActiveSection(id) {
      if (!id || id === activeHeadingId) return;
      activeHeadingId = id;

      Object.keys(tocLinksById).forEach(function (hid) {
        tocLinksById[hid].classList.toggle('is-active', hid === id);
      });

      var parentId = headingParents[id] || id;
      noteCards.forEach(function (card) {
        var target = card.getAttribute('data-section-id') || '';
        var match = target && (target === id || target === parentId);
        card.classList.toggle('is-active-section', !!match);
      });
    }

    if (tocNav && tocList) {
      if (headings.length < 2) {
        tocNav.hidden = true;
      } else {
        tocNav.hidden = false;
        tocList.innerHTML = '';
        headings.forEach(function (h) {
          var li = document.createElement('li');
          var a = document.createElement('a');
          a.href = '#' + h.id;
          a.textContent = (h.textContent || '').trim();
          a.className = 'blog-toc__link' + (h.tagName === 'H3' ? ' blog-toc__sub' : '');
          a.setAttribute('data-target-id', h.id);
          a.addEventListener('click', function () {
            setActiveSection(h.id);
          });
          li.appendChild(a);
          tocList.appendChild(li);
          tocLinksById[h.id] = a;
        });
      }
    }

    // 2. Deterministic rAF-throttled scroll-spy + reading progress bar
    var progressFill = document.getElementById('blog-read-progress-fill');
    var progressPct = document.getElementById('blog-read-progress-pct');
    var rafId = null;

    function updateOnScroll() {
      rafId = null;
      var scrollY = window.scrollY || window.pageYOffset || 0;
      var viewportH = window.innerHeight || document.documentElement.clientHeight;

      if (headings.length > 0) {
        var currentId = headings[0].id;
        if (scrollY >= 100) {
          for (var i = 0; i < headings.length; i++) {
            var top = headings[i].getBoundingClientRect().top;
            if (top <= 145) {
              currentId = headings[i].id;
            } else {
              break;
            }
          }
        }
        setActiveSection(currentId);
      }

      if (progressFill) {
        var rect = prose.getBoundingClientRect();
        var proseTopDoc = rect.top + scrollY;
        var proseBottomDoc = proseTopDoc + rect.height;
        var pct;
        if (scrollY <= 8) {
          pct = 0;
        } else if (scrollY + viewportH >= proseBottomDoc - 24) {
          pct = 100;
        } else {
          var start = Math.max(0, proseTopDoc - 140);
          var end = Math.max(start + 1, proseBottomDoc - viewportH);
          pct = Math.min(100, Math.max(0, Math.round(((scrollY - start) / (end - start)) * 100)));
        }
        progressFill.style.width = pct + '%';
        if (progressPct) progressPct.textContent = pct + '%';
      }
    }

    var onScroll = function () {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateOnScroll);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    updateOnScroll();

    cleanupFns.push(function () {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    });
  }

  initBlogReader();
  document.addEventListener('astro:after-swap', initBlogReader);
})();
