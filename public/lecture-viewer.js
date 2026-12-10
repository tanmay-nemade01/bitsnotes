/* ============================================================
   BitsNotes Lecture Viewer Enhancements
   - Aa Reader Comfort settings (font size, width, serif, sepia)
   - Zen / Focus mode
   - Listen (Web Speech API TTS)
   - Share (Native Share / WhatsApp / Telegram / Copy)
   - Keyboard shortcuts ([ prev, ] next, / search, b bookmark, f focus, ?)
   - Heading anchor # copy links
   - Private per-lecture My Notes drawer (D1-synced for signed-in users)
   ============================================================ */
(function () {
  'use strict';

  var PREFS_KEY = 'bitsnotes-reader-prefs';
  var DEFAULT_PREFS = { scale: '1', width: '920px', font: 'sans', sepia: false };

  function loadPrefs() {
    try {
      var parsed = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
      return Object.assign({}, DEFAULT_PREFS, parsed || {});
    } catch (e) {
      return Object.assign({}, DEFAULT_PREFS);
    }
  }

  function savePrefs(prefs) {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (e) {}
  }

  function applyPrefs(prefs) {
    var root = document.documentElement;
    root.style.setProperty('--reader-font-scale', prefs.scale || '1');
    root.style.setProperty('--reader-max-width', prefs.width || '920px');
    root.style.setProperty(
      '--reader-font-family',
      prefs.font === 'serif' ? 'var(--font-display)' : 'var(--font-body)'
    );
    if (prefs.sepia) {
      root.setAttribute('data-reader-sepia', 'true');
    } else {
      root.removeAttribute('data-reader-sepia');
    }
  }

  // Apply immediately on script load
  applyPrefs(loadPrefs());

  function closeAllPopovers() {
    document.querySelectorAll('.bn-toolbar-popover').forEach(function (el) {
      el.classList.add('hidden');
    });
    document.querySelectorAll('#bn-reader-prefs-btn, #bn-share-btn, #bn-kbd-btn').forEach(function (btn) {
      btn.setAttribute('aria-expanded', 'false');
    });
  }

  function stopTts() {
    try {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch (e) {}
    var ttsBtn = document.getElementById('bn-tts-btn');
    if (ttsBtn) {
      ttsBtn.setAttribute('aria-pressed', 'false');
      var lbl = ttsBtn.querySelector('.bn-tts-label');
      if (lbl) lbl.textContent = 'Listen';
    }
  }

  function toggleFocusMode(forceState) {
    var root = document.documentElement;
    var next = typeof forceState === 'boolean' ? forceState : !root.classList.contains('bn-focus-mode');
    root.classList.toggle('bn-focus-mode', next);
    var focusBtn = document.getElementById('bn-focus-btn');
    if (focusBtn) focusBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
  }

  function initHeadingAnchors() {
    var topicContent = document.getElementById('topic-content');
    if (!topicContent) return;
    topicContent.querySelectorAll('h2[id], h3[id]').forEach(function (heading) {
      if (heading.querySelector('.bn-heading-anchor')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bn-heading-anchor';
      btn.textContent = '#';
      btn.title = 'Copy link to section';
      btn.setAttribute('aria-label', 'Copy link to section');
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var url = window.location.origin + window.location.pathname + window.location.search + '#' + encodeURIComponent(heading.id);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(function () {
            btn.classList.add('is-copied');
            btn.textContent = '✓';
            setTimeout(function () {
              btn.classList.remove('is-copied');
              btn.textContent = '#';
            }, 1500);
          }).catch(function () {});
        }
      });
      heading.appendChild(btn);
    });
  }

  function initLectureViewer() {
    var container = document.getElementById('lecture-viewer-container');
    if (!container) return;

    applyPrefs(loadPrefs());
    initHeadingAnchors();

    if (container.dataset.viewerEnhanced === 'true') return;
    container.dataset.viewerEnhanced = 'true';

    // ─── 1. Aa Reader Comfort Popover ────────────────────────────────
    var prefsBtn = document.getElementById('bn-reader-prefs-btn');
    var prefsPop = document.getElementById('bn-reader-popover');
    if (prefsBtn && prefsPop) {
      function syncPrefsUI() {
        var cur = loadPrefs();
        prefsPop.querySelectorAll('[data-pref-scale]').forEach(function (b) {
          b.setAttribute('aria-pressed', b.getAttribute('data-pref-scale') === cur.scale ? 'true' : 'false');
        });
        prefsPop.querySelectorAll('[data-pref-width]').forEach(function (b) {
          b.setAttribute('aria-pressed', b.getAttribute('data-pref-width') === cur.width ? 'true' : 'false');
        });
        prefsPop.querySelectorAll('[data-pref-font]').forEach(function (b) {
          b.setAttribute('aria-pressed', b.getAttribute('data-pref-font') === cur.font ? 'true' : 'false');
        });
        var sepiaBtn = document.getElementById('bn-pref-sepia');
        if (sepiaBtn) sepiaBtn.setAttribute('aria-pressed', cur.sepia ? 'true' : 'false');
      }

      prefsBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasHidden = prefsPop.classList.contains('hidden');
        closeAllPopovers();
        if (wasHidden) {
          syncPrefsUI();
          prefsPop.classList.remove('hidden');
          prefsBtn.setAttribute('aria-expanded', 'true');
        }
      });

      prefsPop.addEventListener('click', function (e) {
        e.stopPropagation();
        var target = e.target.closest('button');
        if (!target) return;
        var cur = loadPrefs();
        if (target.hasAttribute('data-pref-scale')) cur.scale = target.getAttribute('data-pref-scale');
        if (target.hasAttribute('data-pref-width')) cur.width = target.getAttribute('data-pref-width');
        if (target.hasAttribute('data-pref-font')) cur.font = target.getAttribute('data-pref-font');
        if (target.id === 'bn-pref-sepia') cur.sepia = !cur.sepia;
        savePrefs(cur);
        applyPrefs(cur);
        syncPrefsUI();
      });
    }

    // ─── 2. Focus / Zen Mode ─────────────────────────────────────────
    var focusBtn = document.getElementById('bn-focus-btn');
    var focusExit = document.getElementById('bn-focus-exit-pill');
    if (focusBtn) {
      focusBtn.addEventListener('click', function () {
        closeAllPopovers();
        toggleFocusMode();
      });
    }
    if (focusExit) {
      focusExit.addEventListener('click', function () {
        toggleFocusMode(false);
      });
    }

    // ─── 3. Listen (TTS) ─────────────────────────────────────────────
    var ttsWrap = document.getElementById('bn-tts-wrap');
    var ttsBtn = document.getElementById('bn-tts-btn');
    var ttsRate = document.getElementById('bn-tts-rate');
    if (ttsWrap && ttsBtn && 'speechSynthesis' in window) {
      ttsWrap.classList.remove('hidden');
      var speaking = false;

      ttsBtn.addEventListener('click', function () {
        if (speaking || window.speechSynthesis.speaking) {
          speaking = false;
          stopTts();
          return;
        }
        var contentEl = document.getElementById('topic-content');
        var rawText = contentEl ? (contentEl.innerText || contentEl.textContent || '') : '';
        var cleanText = rawText.replace(/\s+/g, ' ').trim().slice(0, 24000);
        if (!cleanText) return;

        var utter = new SpeechSynthesisUtterance(cleanText);
        utter.rate = ttsRate ? parseFloat(ttsRate.value) || 1 : 1;
        utter.onend = function () { speaking = false; stopTts(); };
        utter.onerror = function () { speaking = false; stopTts(); };
        speaking = true;
        ttsBtn.setAttribute('aria-pressed', 'true');
        var lbl = ttsBtn.querySelector('.bn-tts-label');
        if (lbl) lbl.textContent = 'Stop';
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utter);
      });
    }

    // ─── 4. Share Button ─────────────────────────────────────────────
    var shareBtn = document.getElementById('bn-share-btn');
    var sharePop = document.getElementById('bn-share-popover');
    if (shareBtn && sharePop) {
      var pageTitle = document.title.replace(/\s*\|\s*BitsNotes.*$/, '');
      var shareUrl = window.location.href;
      var waLink = document.getElementById('bn-share-wa');
      var tgLink = document.getElementById('bn-share-tg');
      var copyLinkBtn = document.getElementById('bn-share-copy');
      if (waLink) waLink.href = 'https://wa.me/?text=' + encodeURIComponent(pageTitle + ' — ' + shareUrl);
      if (tgLink) tgLink.href = 'https://t.me/share/url?url=' + encodeURIComponent(shareUrl) + '&text=' + encodeURIComponent(pageTitle);

      shareBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (navigator.share && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
          navigator.share({ title: pageTitle, url: shareUrl }).catch(function () {});
          return;
        }
        var wasHidden = sharePop.classList.contains('hidden');
        closeAllPopovers();
        if (wasHidden) {
          sharePop.classList.remove('hidden');
          shareBtn.setAttribute('aria-expanded', 'true');
        }
      });

      sharePop.addEventListener('click', function (e) { e.stopPropagation(); });
      if (copyLinkBtn) {
        copyLinkBtn.addEventListener('click', function () {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(window.location.href).then(function () {
              copyLinkBtn.textContent = 'Copied!';
              setTimeout(function () { copyLinkBtn.textContent = 'Copy link'; }, 1500);
            }).catch(function () {});
          }
        });
      }
    }

    // ─── 5. Keyboard Shortcuts Popover ───────────────────────────────
    var kbdBtn = document.getElementById('bn-kbd-btn');
    var kbdPop = document.getElementById('bn-kbd-popover');
    if (kbdBtn && kbdPop) {
      kbdBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasHidden = kbdPop.classList.contains('hidden');
        closeAllPopovers();
        if (wasHidden) {
          kbdPop.classList.remove('hidden');
          kbdBtn.setAttribute('aria-expanded', 'true');
        }
      });
      kbdPop.addEventListener('click', function (e) { e.stopPropagation(); });
    }

    // ─── 6. Private "My Notes" Drawer (auth-revealed) ────────────────
    var notesBtn = document.getElementById('bn-my-notes-toggle');
    var notesDrawer = document.getElementById('bn-private-notes-drawer');
    var notesInput = document.getElementById('bn-private-notes-input');
    var notesSaveBtn = document.getElementById('bn-private-notes-save');
    var notesStatus = document.getElementById('bn-private-notes-status');
    var contentEl = document.getElementById('lecture-content');
    var subject = contentEl && contentEl.dataset.subject;
    var lecture = contentEl && contentEl.dataset.lecture;

    if (notesBtn && notesDrawer && notesInput && subject && lecture) {
      var hasSession = Boolean(
        document.cookie.indexOf('__session') !== -1 ||
        document.cookie.indexOf('__rt') !== -1 ||
        (function () { try { return sessionStorage.getItem('bitsnotes-user'); } catch (e) { return null; } })()
      );

      if (hasSession) {
        notesBtn.classList.remove('hidden');
        var loaded = false;
        notesBtn.addEventListener('click', function () {
          var willOpen = notesDrawer.classList.contains('hidden');
          notesDrawer.classList.toggle('hidden', !willOpen);
          notesBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
          if (willOpen && !loaded) {
            loaded = true;
            fetch('/api/notes?subject=' + encodeURIComponent(subject) + '&lecture=' + encodeURIComponent(lecture), {
              credentials: 'same-origin',
            })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (data) {
                if (data && Array.isArray(data.notes) && data.notes.length > 0) {
                  notesInput.value = data.notes[0].body || '';
                }
              })
              .catch(function () {});
          }
        });

        if (notesSaveBtn) {
          notesSaveBtn.addEventListener('click', function () {
            notesSaveBtn.disabled = true;
            if (notesStatus) notesStatus.textContent = 'Saving…';
            fetch('/api/notes', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subject: subject,
                lecture: lecture,
                body: notesInput.value,
              }),
            })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (res) {
                if (notesStatus) {
                  notesStatus.textContent = res && res.deleted ? 'Cleared' : 'Saved';
                }
              })
              .catch(function () {
                if (notesStatus) notesStatus.textContent = 'Save failed';
              })
              .finally(function () {
                notesSaveBtn.disabled = false;
              });
          });
        }
      }
    }
  }

  // Global document handlers (bound once across view transitions)
  if (!window.__bnLectureViewerGlobalBound) {
    window.__bnLectureViewerGlobalBound = true;

    document.addEventListener('click', function () {
      closeAllPopovers();
    });

    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      var inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);

      if (e.key === 'Escape') {
        closeAllPopovers();
        if (document.documentElement.classList.contains('bn-focus-mode')) {
          toggleFocusMode(false);
        }
        return;
      }

      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;
      var container = document.getElementById('lecture-viewer-container');
      if (!container) return;

      if (e.key === '[') {
        var prev = container.dataset.prevUrl;
        if (prev) window.location.href = prev;
      } else if (e.key === ']') {
        var next = container.dataset.nextUrl;
        if (next) window.location.href = next;
      } else if (e.key === '/') {
        e.preventDefault();
        var trigger = document.getElementById('nav-search-btn');
        if (trigger) trigger.click();
      } else if (e.key === 'b' || e.key === 'B') {
        var bm = document.getElementById('bn-bookmark-toggle');
        if (bm && !bm.classList.contains('hidden')) bm.click();
      } else if (e.key === 'f' || e.key === 'F') {
        toggleFocusMode();
      } else if (e.key === '?') {
        var kbdBtn = document.getElementById('bn-kbd-btn');
        if (kbdBtn) kbdBtn.click();
      }
    });

    document.addEventListener('astro:before-swap', function () {
      stopTts();
      closeAllPopovers();
      toggleFocusMode(false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLectureViewer);
  } else {
    initLectureViewer();
  }
  document.addEventListener('astro:page-load', initLectureViewer);
})();
