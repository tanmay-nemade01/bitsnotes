/**
 * BitsNotes AI Chatbot — Client-Side Controller
 * Server-proxied AI study assistant with fast transformer-style word streaming,
 * wide reading drawer (>= 40% screen), interactive starter chips & copy actions.
 */
(function () {
  'use strict';

  var HISTORY_STORAGE_KEY = 'bn_chatbot_history';
  var CONVERSATION_ID_KEY = 'bn_chatbot_conversation_id';
  var CONVERSATION_TURN_KEY = 'bn_chatbot_turn_count';
  var conversationHistory = [];
  var isSending = false;
  var bitsnotesUser = null; // { displayName, ... } from /api/auth/me

  // ─── Request / conversation identifiers ───────────────────────────────
  function generateChatId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function getConversationId() {
    try {
      var existing = sessionStorage.getItem(CONVERSATION_ID_KEY);
      if (existing) return existing;
      var created = generateChatId();
      sessionStorage.setItem(CONVERSATION_ID_KEY, created);
      sessionStorage.setItem(CONVERSATION_TURN_KEY, '0');
      return created;
    } catch (e) {
      return generateChatId();
    }
  }

  function rotateConversationId() {
    var next = generateChatId();
    try {
      sessionStorage.setItem(CONVERSATION_ID_KEY, next);
      sessionStorage.setItem(CONVERSATION_TURN_KEY, '0');
    } catch (e) {}
    return next;
  }

  // Absolute turn index within the current conversation (0-based). Unlike the
  // rolling 20-message history window, this keeps counting across trims.
  function nextTurnIndex() {
    try {
      var current = parseInt(sessionStorage.getItem(CONVERSATION_TURN_KEY) || '0', 10);
      if (!isFinite(current) || current < 0) current = 0;
      sessionStorage.setItem(CONVERSATION_TURN_KEY, String(current + 1));
      return current;
    } catch (e) {
      return 0;
    }
  }

  // Active streaming state
  var activeStreamTimer = null;
  var activeStreamFinish = null;

  // Clean up legacy BYOK sessionStorage keys if present
  try {
    sessionStorage.removeItem('bn_chatbot_config');
    sessionStorage.removeItem('bn_chatbot_mode');
  } catch (e) {}

  // ─── Textbook companion toggle (on by default, persisted per session) ──
  var TEXTBOOK_STORAGE_KEY = 'bn_chatbot_textbook';

  function isTextbookEnabled() {
    try {
      var v = sessionStorage.getItem(TEXTBOOK_STORAGE_KEY);
      return v === null ? true : v === '1';
    } catch (e) {
      return true;
    }
  }

  function setTextbookEnabled(on) {
    try {
      sessionStorage.setItem(TEXTBOOK_STORAGE_KEY, on ? '1' : '0');
    } catch (e) {}
  }

  // ─── Conversation History ─────────────────────────────────────────────
  function loadConversationHistory() {
    try {
      var saved = sessionStorage.getItem(HISTORY_STORAGE_KEY);
      if (saved) {
        var parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.filter(function (m) {
            return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string';
          });
        }
      }
    } catch (e) {
      console.warn('[chatbot] Could not read conversation history', e);
    }
    return [];
  }

  function saveConversationHistory() {
    try {
      sessionStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(conversationHistory));
    } catch (e) {
      console.warn('[chatbot] Failed to persist conversation history', e);
    }
  }

  conversationHistory = loadConversationHistory();

  async function fetchBitsNotesUser() {
    try {
      var res = await fetch('/api/auth/me');
      if (res.ok) {
        var data = await res.json();
        if (data && data.user) {
          bitsnotesUser = data.user;
          return;
        }
      }
    } catch (e) {}
    bitsnotesUser = null;
  }

  // Escape HTML string
  function escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // Ensure KaTeX is loaded and available
  function ensureKaTeX(cb) {
    var ready = function () {
      return window.katex && window.renderMathInElement;
    };
    if (ready()) {
      if (cb) cb();
      return;
    }

    var loadAutoRender = function () {
      if (document.getElementById('katex-autorender-script')) return;
      var ar = document.createElement('script');
      ar.id = 'katex-autorender-script';
      ar.async = true;
      ar.src = '/vendor/katex/contrib/auto-render.min.js';
      document.head.appendChild(ar);
    };

    if (window.katex) {
      loadAutoRender();
    } else if (!document.getElementById('katex-script')) {
      var s = document.createElement('script');
      s.id = 'katex-script';
      s.async = true;
      s.src = '/vendor/katex/katex.min.js';
      s.onload = loadAutoRender;
      document.head.appendChild(s);
    }
    var startedAt = Date.now();
    var poll = setInterval(function () {
      if (ready()) {
        clearInterval(poll);
        if (cb) cb();
      } else if (Date.now() - startedAt > 20000) {
        clearInterval(poll);
      }
    }, 100);
  }

  // Typeset KaTeX equations inside a target element
  function typesetElement(el) {
    if (!el) return;
    ensureKaTeX(function () {
      try {
        window.renderMathInElement(el, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '\\[', right: '\\]', display: true },
            { left: '\\(', right: '\\)', display: false },
            { left: '$', right: '$', display: false }
          ],
          throwOnError: false
        });
      } catch (err) {
        console.warn('[chatbot] KaTeX render error:', err);
      }
    });
  }

  // Markdown & LaTeX parsing for assistant bubbles
  function renderMarkdown(text) {
    if (!text) return '';

    var stash = [];
    function saveToken(content, isBlock) {
      var prefix = isBlock ? '___BN_BLOCK_' : '___BN_INLINE_';
      var key = prefix + stash.length + '___';
      stash.push({ key: key, html: content, isBlock: Boolean(isBlock) });
      return key;
    }

    var processed = String(text).replace(/\r\n/g, '\n');

    // 1. Stash fenced code blocks with header and 1-click copy
    processed = processed.replace(/```([a-zA-Z0-9_\-\+]*)\n?([\s\S]*?)```/g, function (_match, lang, code) {
      var cleanCode = code.replace(/^\n+|\n+$/g, '');
      var langLabel = lang ? lang.toLowerCase() : 'code';
      return saveToken(
        '<div class="bn-code-block">' +
          '<div class="bn-code-header">' +
            '<span class="bn-code-lang">' + escapeHtml(langLabel) + '</span>' +
            '<button type="button" class="bn-code-copy-btn" title="Copy code">' +
              '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>' +
              '<span>Copy</span>' +
            '</button>' +
          '</div>' +
          '<pre><code>' + escapeHtml(cleanCode) + '</code></pre>' +
        '</div>',
        true
      );
    });

    // 2. Stash inline code
    processed = processed.replace(/`([^`\n]+)`/g, function (_match, code) {
      return saveToken('<code>' + escapeHtml(code) + '</code>', false);
    });

    // 3. Stash Display Math: $$...$$ or \[...\]
    processed = processed.replace(/\$\$([\s\S]*?)\$\$/g, function (_match, math) {
      var cleanMath = math.trim();
      return '\n' + saveToken('<div class="bn-math-display">\\[' + escapeHtml(cleanMath) + '\\]</div>', true) + '\n';
    });
    processed = processed.replace(/\\\[([\s\S]*?)\\\]/g, function (_match, math) {
      var cleanMath = math.trim();
      return '\n' + saveToken('<div class="bn-math-display">\\[' + escapeHtml(cleanMath) + '\\]</div>', true) + '\n';
    });

    // 4. Stash Inline Math: \(...\) or $...$ (avoid matching currency like $5 and $10)
    processed = processed.replace(/\\\(([\s\S]*?)\\\)/g, function (_match, math) {
      return saveToken('\\(' + escapeHtml(math.trim()) + '\\)', false);
    });
    processed = processed.replace(/(^|[^\\\$])\$(?!\s)([^\$\n]+?)(?<!\s)\$(?!\d)/g, function (_match, prefix, math) {
      return prefix + saveToken('\\(' + escapeHtml(math.trim()) + '\\)', false);
    });

    // 5. Escape rest of HTML text safely
    processed = escapeHtml(processed);

    // 6. Normalize leading `* ` or `• ` bullets to `- ` BEFORE inline emphasis runs
    processed = processed.replace(/^[ \t]*(?:\*(?!\*)|[•‣▪])[ \t]+/gm, '- ');

    // 7. Inline bold & single-line italic formatting
    processed = processed.replace(/\*\*([^\*\n]+?)\*\*/g, '<strong>$1</strong>');
    processed = processed.replace(/(^|[^\*])\*(?!\s)([^\*\n]+?)(?<!\s)\*(?!\*)/g, '$1<em>$2</em>');

    // 8. Block-level parsing: Headings, Blockquotes, Lists, Tables, and Paragraphs
    var lines = processed.split('\n');
    var inUl = false;
    var inOl = false;
    var inTable = false;
    var tableRows = [];
    var blocks = [];
    var paraLines = [];
    var bqLines = [];

    function flushParagraph() {
      if (paraLines.length === 0) return;
      var content = paraLines.join('<br/>').trim();
      if (content) {
        blocks.push('<p>' + content + '</p>');
      }
      paraLines = [];
    }

    function flushBlockquote() {
      if (bqLines.length === 0) return;
      var content = bqLines.join('<br/>').trim();
      if (content) {
        blocks.push('<blockquote class="bn-blockquote">' + content + '</blockquote>');
      }
      bqLines = [];
    }

    function closeLists() {
      if (inUl) { blocks.push('</ul>'); inUl = false; }
      if (inOl) { blocks.push('</ol>'); inOl = false; }
    }

    function flushTable() {
      if (tableRows.length === 0) return;
      var html = '<div class="bn-table-wrapper"><table class="bn-markdown-table">';
      var startIdx = 0;
      if (tableRows.length >= 2 && /^[\s\|\:\-\+]+$/.test(tableRows[1].raw)) {
        html += '<thead><tr>';
        tableRows[0].cells.forEach(function (cell) {
          html += '<th>' + cell + '</th>';
        });
        html += '</tr></thead>';
        startIdx = 2;
      }
      html += '<tbody>';
      for (var r = startIdx; r < tableRows.length; r++) {
        if (/^[\s\|\:\-\+]+$/.test(tableRows[r].raw)) continue;
        html += '<tr>';
        tableRows[r].cells.forEach(function (cell) {
          html += '<td>' + cell + '</td>';
        });
        html += '</tr>';
      }
      html += '</tbody></table></div>';
      blocks.push(html);
      tableRows = [];
      inTable = false;
    }

    function isNextNonEmptyLineListItem(startIdx, type) {
      for (var j = startIdx; j < lines.length; j++) {
        var t = lines[j].trim();
        if (!t) continue;
        if (type === 'ul') return /^[\-\*]\s+/.test(t);
        if (type === 'ol') return /^\d+\.\s+/.test(t);
        return false;
      }
      return false;
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.trim();

      // Blank line handling
      if (!trimmed) {
        flushParagraph();
        flushBlockquote();
        if (inTable) flushTable();
        if (inUl && !isNextNonEmptyLineListItem(i + 1, 'ul')) closeLists();
        if (inOl && !isNextNonEmptyLineListItem(i + 1, 'ol')) closeLists();
        continue;
      }

      // Skip standalone horizontal rule lines
      if (/^(?:---|\*\*\*|___)$/.test(trimmed)) {
        flushParagraph();
        flushBlockquote();
        closeLists();
        if (inTable) flushTable();
        continue;
      }

      // Stashed block token on its own line (code block or display math)
      if (/^___BN_BLOCK_\d+___$/.test(trimmed)) {
        flushParagraph();
        flushBlockquote();
        closeLists();
        if (inTable) flushTable();
        blocks.push(trimmed);
        continue;
      }

      // Markdown table row
      var isTableRow = trimmed.length > 2 && trimmed.indexOf('|') !== -1 && (trimmed.startsWith('|') || trimmed.endsWith('|'));
      if (isTableRow) {
        flushParagraph();
        flushBlockquote();
        closeLists();
        inTable = true;
        var cells = trimmed.split('|');
        if (trimmed.startsWith('|')) cells.shift();
        if (trimmed.endsWith('|')) cells.pop();
        tableRows.push({
          raw: trimmed,
          cells: cells.map(function (c) { return c.trim(); })
        });
        continue;
      } else if (inTable) {
        flushTable();
      }

      // Blockquote line (escaped '>' becomes '&gt;')
      var bqMatch = trimmed.match(/^&gt;\s?(.*)$/);
      if (bqMatch) {
        flushParagraph();
        closeLists();
        bqLines.push(bqMatch[1]);
        continue;
      } else if (bqLines.length > 0) {
        flushBlockquote();
      }

      // Headings (# to ######)
      var hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (hMatch) {
        flushParagraph();
        closeLists();
        var level = hMatch[1].length;
        if (level <= 2) {
          blocks.push('<h3 class="font-bold text-base mt-3.5 mb-1.5">' + hMatch[2] + '</h3>');
        } else {
          blocks.push('<h4 class="font-bold text-sm mt-3 mb-1">' + hMatch[2] + '</h4>');
        }
        continue;
      }

      // Unordered list item
      var ulMatch = line.match(/^\s*[\-\*]\s+(.*)$/);
      if (ulMatch) {
        flushParagraph();
        if (inOl) { blocks.push('</ol>'); inOl = false; }
        if (!inUl) { blocks.push('<ul>'); inUl = true; }
        blocks.push('<li>' + ulMatch[1] + '</li>');
        continue;
      }

      // Ordered list item
      var olMatch = line.match(/^\s*(\d+)\.\s+(.*)$/);
      if (olMatch) {
        flushParagraph();
        if (inUl) { blocks.push('</ul>'); inUl = false; }
        if (!inOl) { blocks.push('<ol>'); inOl = true; }
        blocks.push('<li>' + olMatch[2] + '</li>');
        continue;
      }

      // Normal paragraph line
      closeLists();
      paraLines.push(line);
    }

    flushParagraph();
    flushBlockquote();
    closeLists();
    if (inTable) flushTable();

    processed = blocks.join('');

    // 9. Restore stashed tokens in reverse order using function replacer (prevents $$ corruption)
    for (var k = stash.length - 1; k >= 0; k--) {
      (function (item) {
        processed = processed.replace(item.key, function () {
          return item.html;
        });
      })(stash[k]);
    }

    return processed;
  }

  function getSubjectName() {
    var contentEl = document.getElementById('lecture-content');
    if (contentEl && contentEl.dataset.subject) {
      return contentEl.dataset.subject;
    }
    var pathParts = window.location.pathname.split('/').filter(Boolean);
    if (pathParts.length >= 2 && pathParts[0] === 'view') {
      var rawSubject = decodeURIComponent(pathParts[1]);
      return rawSubject.replace(/-/g, ' ');
    }
    return 'Subject';
  }

  function getLectureFolderName() {
    var contentEl = document.getElementById('lecture-content');
    if (contentEl && contentEl.dataset.lecture) {
      return contentEl.dataset.lecture;
    }
    return '';
  }

  function chatSlugify(text) {
    return String(text || '')
      .toLowerCase()
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/[^\w\-]+/g, '')
      .replace(/\-\-+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '');
  }

  function attachFeedbackBar(msgDiv, requestId) {
    if (!msgDiv || !requestId || msgDiv.querySelector('.bn-rlhf-bar')) return;

    var bar = document.createElement('div');
    bar.className = 'bn-rlhf-bar';
    bar.innerHTML =
      '<span>Helpful?</span>' +
      '<button type="button" class="bn-rlhf-btn" data-rating="1" aria-pressed="false" title="Helpful">👍</button>' +
      '<button type="button" class="bn-rlhf-btn" data-rating="-1" aria-pressed="false" title="Needs improvement">👎</button>' +
      '<span class="bn-rlhf-status"></span>' +
      '<div class="bn-rlhf-chips hidden">' +
        '<button type="button" class="bn-rlhf-chip" data-reason="hallucinated">Hallucinated</button>' +
        '<button type="button" class="bn-rlhf-chip" data-reason="too_vague">Too vague</button>' +
        '<button type="button" class="bn-rlhf-chip" data-reason="out_of_syllabus">Out of syllabus</button>' +
        '<button type="button" class="bn-rlhf-chip" data-reason="confusing">Confusing</button>' +
      '</div>';

    var upBtn = bar.querySelector('[data-rating="1"]');
    var downBtn = bar.querySelector('[data-rating="-1"]');
    var statusEl = bar.querySelector('.bn-rlhf-status');
    var chipsWrap = bar.querySelector('.bn-rlhf-chips');

    function sendFeedback(rating, reason) {
      fetch('/api/chatbot/feedback', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: requestId, rating: rating, reason: reason || null }),
      }).catch(function () {});
    }

    upBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      upBtn.setAttribute('aria-pressed', 'true');
      downBtn.setAttribute('aria-pressed', 'false');
      if (chipsWrap) chipsWrap.classList.add('hidden');
      if (statusEl) statusEl.textContent = 'Thanks!';
      sendFeedback(1, null);
    });

    downBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      downBtn.setAttribute('aria-pressed', 'true');
      upBtn.setAttribute('aria-pressed', 'false');
      if (chipsWrap) chipsWrap.classList.remove('hidden');
      if (statusEl) statusEl.textContent = 'What missed?';
      sendFeedback(-1, null);
    });

    if (chipsWrap) {
      chipsWrap.querySelectorAll('.bn-rlhf-chip').forEach(function (chip) {
        chip.addEventListener('click', function (e) {
          e.stopPropagation();
          var reason = chip.getAttribute('data-reason');
          chipsWrap.querySelectorAll('.bn-rlhf-chip').forEach(function (c) {
            c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
          });
          if (statusEl) statusEl.textContent = 'Feedback saved';
          sendFeedback(-1, reason);
        });
      });
    }

    msgDiv.appendChild(bar);
  }

  // Attach code copy & message copy actions to a message element
  function attachBubbleCopyActions(msgDiv, bubble, fullText) {
    if (!bubble) return;

    // 1. Code block copy buttons
    var codeButtons = bubble.querySelectorAll('.bn-code-copy-btn');
    codeButtons.forEach(function (btn) {
      if (btn.dataset.bnInited) return;
      btn.dataset.bnInited = 'true';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var block = btn.closest('.bn-code-block');
        var pre = block ? block.querySelector('pre') : null;
        var code = pre ? pre.textContent : '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(function () {
            btn.classList.add('copied');
            btn.innerHTML = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"></path></svg><span>Copied!</span>';
            setTimeout(function () {
              btn.classList.remove('copied');
              btn.innerHTML = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg><span>Copy</span>';
            }, 2000);
          });
        }
      });
    });

    // 2. Message answer copy button
    if (msgDiv && !msgDiv.querySelector('.bn-msg-actions')) {
      var actions = document.createElement('div');
      actions.className = 'bn-msg-actions';
      actions.innerHTML =
        '<button type="button" class="bn-msg-copy-btn" title="Copy answer to clipboard">' +
          '<svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">' +
            '<path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path>' +
          '</svg>' +
          '<span>Copy answer</span>' +
        '</button>';

      var copyBtn = actions.querySelector('.bn-msg-copy-btn');
      copyBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(fullText).then(function () {
            copyBtn.classList.add('copied');
            copyBtn.innerHTML = '<svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"></path></svg><span>Copied!</span>';
            setTimeout(function () {
              copyBtn.classList.remove('copied');
              copyBtn.innerHTML = '<svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg><span>Copy answer</span>';
            }, 2000);
          });
        }
      });

      msgDiv.appendChild(actions);
    }
  }

  // Append a static message immediately (for historical or user messages)
  function appendMessage(role, content, isHtml) {
    var container = document.getElementById('bn-chatbot-messages');
    if (!container) return;

    var msgDiv = document.createElement('div');
    msgDiv.className = 'bn-msg ' + role;

    var bubble = document.createElement('div');
    bubble.className = 'bn-msg-bubble';

    if (isHtml) {
      bubble.innerHTML = content;
    } else {
      bubble.innerHTML = renderMarkdown(content);
    }

    msgDiv.appendChild(bubble);
    container.appendChild(msgDiv);

    typesetElement(bubble);

    if (role === 'assistant' && !isHtml) {
      attachBubbleCopyActions(msgDiv, bubble, content);
    }

    container.scrollTop = container.scrollHeight;
  }

  // ─── Transformer Fast Word-by-Word Streaming Animation ───────────────
  function stopActiveStream() {
    if (activeStreamTimer) {
      clearInterval(activeStreamTimer);
      activeStreamTimer = null;
    }
    if (activeStreamFinish) {
      var fn = activeStreamFinish;
      activeStreamFinish = null;
      fn();
    }
  }

  function streamAssistantMessage(fullText, sources, onFinished) {
    stopActiveStream();

    var container = document.getElementById('bn-chatbot-messages');
    if (!container) {
      if (onFinished) onFinished();
      return;
    }

    var msgDiv = document.createElement('div');
    msgDiv.className = 'bn-msg assistant bn-msg-streaming';

    var bubble = document.createElement('div');
    bubble.className = 'bn-msg-bubble';

    var contentDiv = document.createElement('div');
    contentDiv.className = 'bn-msg-content';

    var cursor = document.createElement('span');
    cursor.className = 'bn-streaming-cursor';
    cursor.setAttribute('aria-hidden', 'true');

    bubble.appendChild(contentDiv);
    bubble.appendChild(cursor);
    msgDiv.appendChild(bubble);
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;

    // Tokenize full reply into words & whitespace sequences
    var tokens = fullText.split(/(\s+)/);
    var tokenIndex = 0;
    var accumulated = '';

    // Fast transformer pacing:
    // 38ms per tick (25ms × 1.5 on user request). A typical answer now
    // streams over ~2.7 to 4.8 seconds — the arrival reads naturally
    // instead of flashing by.
    var totalTokens = tokens.length;
    var targetTicks = Math.min(80, Math.max(25, Math.round(totalTokens / 4)));
    var tokensPerTick = Math.max(2, Math.ceil(totalTokens / targetTicks));

    function finish() {
      if (activeStreamTimer) {
        clearInterval(activeStreamTimer);
        activeStreamTimer = null;
      }
      activeStreamFinish = null;

      msgDiv.classList.remove('bn-msg-streaming');
      if (cursor && cursor.parentNode) {
        cursor.remove();
      }

      // Final complete high-fidelity markdown render
      contentDiv.innerHTML = renderMarkdown(fullText);

      // Math typesetting
      typesetElement(contentDiv);

      // Attach copy code and copy response actions
      attachBubbleCopyActions(msgDiv, bubble, fullText);

      // Append sources footer if present
      if (sources && sources.length > 0) {
        appendSourcesFooter(sources, bubble);
      }

      container.scrollTop = container.scrollHeight;

      if (onFinished) onFinished();
    }

    activeStreamFinish = finish;

    // Click anywhere on the streaming bubble to instantly reveal
    msgDiv.addEventListener('click', function onClick() {
      if (activeStreamTimer) {
        finish();
        msgDiv.removeEventListener('click', onClick);
      }
    });

    activeStreamTimer = setInterval(function () {
      for (var i = 0; i < tokensPerTick && tokenIndex < tokens.length; i++) {
        accumulated += tokens[tokenIndex];
        tokenIndex++;
      }

      // During stream, safely close unclosed code blocks for display
      var textToRender = accumulated;
      var fenceCount = (textToRender.match(/```/g) || []).length;
      if (fenceCount % 2 === 1) {
        textToRender += '\n```';
      }

      contentDiv.innerHTML = renderMarkdown(textToRender);
      container.scrollTop = container.scrollHeight;

      if (tokenIndex >= tokens.length) {
        finish();
      }
    }, 38);
  }

  // ─── Welcome Card with 4 Interactive Starter Chips ─────────────────────
  function appendWelcomeMessage() {
    var container = document.getElementById('bn-chatbot-messages');
    if (!container) return;

    var subject = getSubjectName();
    var welcomeDiv = document.createElement('div');
    welcomeDiv.className = 'bn-welcome-card';
    welcomeDiv.innerHTML =
      '<div class="bn-welcome-header">' +
        '<div class="bn-welcome-icon">✨</div>' +
        '<div class="bn-welcome-text">' +
          '<h4>AI Study Assistant for <strong>' + escapeHtml(subject) + '</strong></h4>' +
          '<p>Ask questions about this lecture notes or select a 1-click prompt to get started:</p>' +
        '</div>' +
      '</div>' +
      '<div class="bn-starter-chips">' +
        '<button type="button" class="bn-starter-chip" data-prompt="Summarize this lecture notes in 3 concise bullet points with key takeaways.">' +
          '<span class="bn-chip-icon">💡</span>' +
          '<span class="bn-chip-text">Summarize key takeaways</span>' +
        '</button>' +
        '<button type="button" class="bn-starter-chip" data-prompt="Give me 3 practice quiz questions based on this lecture with answers.">' +
          '<span class="bn-chip-icon">❓</span>' +
          '<span class="bn-chip-text">3 practice questions</span>' +
        '</button>' +
        '<button type="button" class="bn-starter-chip" data-prompt="Explain the key formulas and core definitions from this lecture notes.">' +
          '<span class="bn-chip-icon">📐</span>' +
          '<span class="bn-chip-text">Key formulas & definitions</span>' +
        '</button>' +
        '<button type="button" class="bn-starter-chip" data-prompt="What does the textbook companion say about the main topics in this lecture?">' +
          '<span class="bn-chip-icon">📖</span>' +
          '<span class="bn-chip-text">Textbook companion insights</span>' +
        '</button>' +
        '<button type="button" class="bn-starter-chip" data-prompt="Explain the hardest concept in this lecture simply with an everyday analogy, as if I am stuck.">' +
          '<span class="bn-chip-icon">🧩</span>' +
          '<span class="bn-chip-text">Explain like I\'m stuck</span>' +
        '</button>' +
        '<button type="button" class="bn-starter-chip" data-prompt="Let\'s do teach-it-back mode: ask me to explain one key concept from this lecture in my own words, then grade what I covered and what I missed.">' +
          '<span class="bn-chip-icon">🎓</span>' +
          '<span class="bn-chip-text">Teach it back</span>' +
        '</button>' +
      '</div>';

    container.appendChild(welcomeDiv);
    container.scrollTop = container.scrollHeight;
  }

  function clearChat() {
    stopActiveStream();
    stopThinkingPhases();
    var container = document.getElementById('bn-chatbot-messages');
    if (container) container.innerHTML = '';
    conversationHistory = [];
    saveConversationHistory();
    rotateConversationId();
    appendWelcomeMessage();
  }

  // ─── Thinking indicator (Claude-style wait state) ──────────────────────
  var thinkingPhaseTimer = null;

  var THINKING_PHASES = [
    'Reading the lecture notes',
    'Connecting the ideas',
    'Thinking through your doubt',
    'Almost there'
  ];

  function stopThinkingPhases() {
    if (thinkingPhaseTimer) {
      clearInterval(thinkingPhaseTimer);
      thinkingPhaseTimer = null;
    }
  }

  function showTypingIndicator() {
    var container = document.getElementById('bn-chatbot-messages');
    if (!container) return null;

    var msgDiv = document.createElement('div');
    msgDiv.className = 'bn-msg assistant';
    msgDiv.id = 'bn-typing-indicator';

    var bubble = document.createElement('div');
    bubble.className = 'bn-msg-bubble bn-thinking-bubble';
    bubble.innerHTML =
      '<span class="bn-thinking-icon" aria-hidden="true">' +
        '<svg fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">' +
          '<path stroke-linecap="round" stroke-linejoin="round" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3z"></path>' +
        '</svg>' +
      '</span>' +
      '<span class="bn-thinking-label" id="bn-thinking-label" role="status">' +
        THINKING_PHASES[0] + '…' +
      '</span>';

    msgDiv.appendChild(bubble);
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;

    // Rotate status phases so the wait reads like real progress (mirrors the
    // server pipeline: retrieval → assembly → model). The tick is
    // self-terminating in case the indicator is removed by another path.
    var phase = 0;
    stopThinkingPhases();
    thinkingPhaseTimer = setInterval(function () {
      var label = document.getElementById('bn-thinking-label');
      if (!label) {
        stopThinkingPhases();
        return;
      }
      phase = (phase + 1) % THINKING_PHASES.length;
      label.style.opacity = '0';
      setTimeout(function () {
        var el = document.getElementById('bn-thinking-label');
        if (!el) return;
        el.textContent = THINKING_PHASES[phase] + '…';
        el.style.opacity = '1';
      }, 360);
    }, 2600);

    return msgDiv;
  }

  function hideTypingIndicator() {
    stopThinkingPhases();
    var el = document.getElementById('bn-typing-indicator');
    if (el) el.remove();
  }

  // ─── Settings / Account view management ───────────────────────────────
  function showSettingsView() {
    var mainView = document.getElementById('bn-chat-view-main');
    var settingsView = document.getElementById('bn-chat-view-settings');
    var backBtn = document.getElementById('bn-chat-back-btn');
    var settingsAvatar = document.getElementById('bn-chat-settings-avatar');

    if (backBtn) {
      backBtn.style.display = bitsnotesUser ? 'flex' : 'none';
    }
    if (settingsAvatar) {
      settingsAvatar.style.display = bitsnotesUser ? 'none' : 'flex';
    }

    updateBitsNotesAccountPanel();

    if (mainView) mainView.classList.remove('active');
    if (settingsView) settingsView.classList.add('active');
  }

  function updateBitsNotesAccountPanel() {
    var loggedIn = document.getElementById('bn-bitsnotes-logged-in');
    var loggedOut = document.getElementById('bn-bitsnotes-logged-out');
    var footer = document.getElementById('bn-bitsnotes-footer');
    var usernameEl = document.getElementById('bn-bitsnotes-username');
    var titleEl = document.getElementById('bn-chat-settings-title');
    var subtitleEl = document.getElementById('bn-chat-settings-subtitle');

    if (bitsnotesUser) {
      if (loggedIn) loggedIn.classList.remove('hidden');
      if (loggedOut) loggedOut.classList.add('hidden');
      if (footer) footer.classList.remove('hidden');
      if (usernameEl) usernameEl.textContent = bitsnotesUser.displayName || bitsnotesUser.email || 'User';
      if (titleEl) titleEl.textContent = 'BitsNotes AI';
      if (subtitleEl) subtitleEl.textContent = 'Account & access';
    } else {
      if (loggedIn) loggedIn.classList.add('hidden');
      if (loggedOut) loggedOut.classList.remove('hidden');
      if (footer) footer.classList.add('hidden');
      if (titleEl) titleEl.textContent = 'BitsNotes AI';
      if (subtitleEl) subtitleEl.textContent = 'AI Study Assistant';
    }
  }

  function showChatView() {
    var mainView = document.getElementById('bn-chat-view-main');
    var settingsView = document.getElementById('bn-chat-view-settings');

    if (settingsView) settingsView.classList.remove('active');
    if (mainView) mainView.classList.add('active');

    setTimeout(function () {
      var inputEl = document.getElementById('bn-chatbot-input');
      if (inputEl) inputEl.focus();
    }, 200);
  }

  function openModal() {
    var panel = document.getElementById('bn-chatbot-panel');
    if (panel && !panel.classList.contains('open')) {
      openPanel();
    }
    showSettingsView();
  }

  function closeModal() {
    showChatView();
  }

  function openPanel() {
    var panel = document.getElementById('bn-chatbot-panel');
    if (!panel) return;

    // Restore wide reading mode preference
    try {
      if (sessionStorage.getItem('bn_chat_wide') === '1') {
        panel.classList.add('wide-mode');
      }
    } catch (e) {}

    document.body.classList.add('bn-chatbot-open');
    panel.classList.add('open');

    if (!bitsnotesUser) {
      showSettingsView();
    } else {
      showChatView();
      var container = document.getElementById('bn-chatbot-messages');
      if (container && container.children.length === 0) {
        if (conversationHistory.length > 0) {
          conversationHistory.forEach(function (m) {
            appendMessage(m.role, m.content);
          });
        } else {
          appendWelcomeMessage();
        }
      }
    }
  }

  function openPanelWithFreshUser() {
    if (!bitsnotesUser) {
      fetchBitsNotesUser().then(function () {
        openPanel();
      });
    } else {
      openPanel();
    }
  }

  function closePanel() {
    stopActiveStream();
    var panel = document.getElementById('bn-chatbot-panel');
    if (panel) {
      panel.classList.remove('open');
    }
    document.body.classList.remove('bn-chatbot-open');
  }

  // ─── Message submission ───────────────────────────────────────────────
  async function handleUserSubmit(e) {
    if (e) e.preventDefault();
    if (isSending) return;

    var inputEl = document.getElementById('bn-chatbot-input');
    if (!inputEl) return;

    var userQuery = inputEl.value.trim();
    if (!userQuery) return;

    if (!bitsnotesUser) {
      await fetchBitsNotesUser();
    }
    if (!bitsnotesUser) {
      openModal();
      return;
    }

    // Remove welcome card if starting conversation
    var welcomeCard = document.querySelector('.bn-welcome-card');
    if (welcomeCard) {
      welcomeCard.remove();
    }

    inputEl.value = '';
    inputEl.style.height = 'auto';

    appendMessage('user', userQuery);
    conversationHistory.push({ role: 'user', content: userQuery });
    if (conversationHistory.length > 20) {
      conversationHistory = conversationHistory.slice(-20);
    }
    saveConversationHistory();

    isSending = true;
    var sendBtn = document.getElementById('bn-chatbot-send');
    if (sendBtn) sendBtn.disabled = true;
    var clearBtn = document.getElementById('bn-chat-clear-btn');
    if (clearBtn) clearBtn.disabled = true;

    showTypingIndicator();

    try {
      await handleBitsNotesSubmit(userQuery);
    } finally {
      isSending = false;
      if (sendBtn) sendBtn.disabled = false;
      if (clearBtn) clearBtn.disabled = false;
    }
  }

  // ─── Sources footer ───────────────────────────────────────────────────
  function appendSourcesFooter(sources, targetBubble) {
    try {
      if (!sources || sources.length === 0) return;
      var bubble = targetBubble;
      if (!bubble) {
        var container = document.getElementById('bn-chatbot-messages');
        if (!container) return;
        var bubbles = container.querySelectorAll('.bn-msg.assistant .bn-msg-bubble');
        if (!bubbles || bubbles.length === 0) return;
        bubble = bubbles[bubbles.length - 1];
      }
      var footer = document.createElement('div');
      footer.className = 'bn-sources';
      var label = document.createElement('span');
      label.className = 'bn-sources-label';
      label.textContent = 'Sources: ';
      footer.appendChild(label);
      var subjSlug = chatSlugify(getSubjectName());
      sources.forEach(function (s, idx) {
        if (idx > 0) footer.appendChild(document.createTextNode(' · '));
        var isTextbook = s && s.kind === 'textbook';
        var el;
        if (!isTextbook && s && s.slug && subjSlug) {
          el = document.createElement('a');
          el.href = '/view/' + encodeURIComponent(subjSlug) + '/' + encodeURIComponent(s.slug);
          el.setAttribute('data-astro-prefetch', '');
        } else {
          el = document.createElement('span');
        }
        el.className = 'bn-source-chip' + (isTextbook ? ' bn-source-chip-textbook' : '');
        el.textContent = (isTextbook ? '📖 ' : '') + (s.title || s.folderName || 'Related lecture');
        el.title = (isTextbook ? 'Textbook: ' : '') + (s.title || '') + (s.folderName ? ' (' + s.folderName + ')' : '');
        footer.appendChild(el);
      });
      bubble.appendChild(footer);
    } catch (e) {}
  }

  // ─── Server Proxy Submission & Streaming Output ───────────────────────
  async function handleBitsNotesSubmit(userQuery) {
    var rollingMessages = conversationHistory.slice(-8).map(function (m) {
      return { role: m.role, content: m.content };
    });

    var turnIndex = nextTurnIndex();
    var reqId = generateChatId();

    try {
      var res = await fetch('/api/chatbot/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_id: reqId,
          conversation_id: getConversationId(),
          turn_index: turnIndex,
          page_url: window.location.pathname + window.location.search,
          subject: getSubjectName(),
          lectureFolder: getLectureFolderName(),
          query: userQuery,
          includeTextbook: isTextbookEnabled(),
          stream: true,
          messages: rollingMessages
        }),
      });

      hideTypingIndicator();

      if (!res.ok) {
        var errData = {};
        try { errData = await res.json(); } catch (e) {}

        if (conversationHistory.length > 0 && conversationHistory[conversationHistory.length - 1].role === 'user') {
          conversationHistory.pop();
        }
        saveConversationHistory();

        if (errData.limitReached) {
          appendMessage(
            'system',
            '⚠️ <strong>Daily fair-use limit reached</strong><br/>You\'ve reached today\'s fair-use limit. Please try again tomorrow.',
            true
          );
        } else if (res.status === 401) {
          appendMessage(
            'system',
            '⚠️ <strong>' + escapeHtml(errData.error || 'Authentication required.') + '</strong><br/><a href="/auth/signin" class="bn-chat-link" style="text-decoration:underline; font-weight:600;">Sign in to continue</a>',
            true
          );
        } else {
          var msg = errData.error ? escapeHtml(errData.error) : 'Chatbot is under heavy use, please try again later.';
          appendMessage('system', '⚠️ <strong>' + msg + '</strong>', true);
        }
        return;
      }

      var contentType = res.headers.get('Content-Type') || '';
      if (contentType.indexOf('text/event-stream') !== -1 && res.body && res.body.getReader) {
        var container = document.getElementById('bn-chatbot-messages');
        if (!container) return;

        var msgDiv = document.createElement('div');
        msgDiv.className = 'bn-msg assistant bn-msg-streaming';
        var bubble = document.createElement('div');
        bubble.className = 'bn-msg-bubble';
        var contentDiv = document.createElement('div');
        contentDiv.className = 'bn-msg-content';
        var cursor = document.createElement('span');
        cursor.className = 'bn-streaming-cursor';
        cursor.setAttribute('aria-hidden', 'true');
        bubble.appendChild(contentDiv);
        bubble.appendChild(cursor);
        msgDiv.appendChild(bubble);
        container.appendChild(msgDiv);
        container.scrollTop = container.scrollHeight;

        var streamSources = [];
        var streamReqId = reqId;
        var accumulated = '';
        var rafScheduled = false;
        var streamErrored = false;
        var streamFinished = false;

        function paintPartial() {
          rafScheduled = false;
          // A frame queued by the last delta must not overwrite the final,
          // math-typeset render.
          if (streamFinished) return;
          var textToRender = accumulated.replace(/^UserSafety\s*:\s*safe\s*(\n+|$)/i, '');
          var fenceCount = (textToRender.match(/```/g) || []).length;
          if (fenceCount % 2 === 1) textToRender += '\n```';
          contentDiv.innerHTML = renderMarkdown(textToRender);
          container.scrollTop = container.scrollHeight;
        }

        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var sseBuffer = '';

        function processSseLines(lines) {
          for (var sIdx = 0; sIdx < lines.length; sIdx++) {
            var rawL = lines[sIdx].trim();
            if (!rawL || rawL.indexOf('data:') !== 0) continue;
            var jsonStr = rawL.slice(5).trim();
            var evt;
            try { evt = JSON.parse(jsonStr); } catch (e) { continue; }

            if (evt.type === 'meta') {
              if (evt.requestId) streamReqId = evt.requestId;
              if (Array.isArray(evt.sources)) streamSources = evt.sources;
            } else if (evt.type === 'delta' && typeof evt.content === 'string') {
              accumulated += evt.content;
              if (!rafScheduled) {
                rafScheduled = true;
                requestAnimationFrame(paintPartial);
              }
            } else if (evt.type === 'error') {
              streamErrored = true;
            }
          }
        }

        while (true) {
          var chunkRes = await reader.read();
          if (chunkRes.done) break;
          sseBuffer += decoder.decode(chunkRes.value, { stream: true });
          var sseLines = sseBuffer.split(/\r?\n/);
          sseBuffer = sseLines.pop() || '';
          processSseLines(sseLines);
        }
        sseBuffer += decoder.decode();
        if (sseBuffer.trim()) {
          processSseLines(sseBuffer.split(/\r?\n/));
        }

        streamFinished = true;
        msgDiv.classList.remove('bn-msg-streaming');
        if (cursor && cursor.parentNode) cursor.remove();

        var finalReply = accumulated.replace(/^UserSafety\s*:\s*safe\s*(\n+|$)/i, '').trim();
        if (streamErrored && !finalReply) {
          msgDiv.remove();
          if (conversationHistory.length > 0 && conversationHistory[conversationHistory.length - 1].role === 'user') {
            conversationHistory.pop();
          }
          saveConversationHistory();
          appendMessage('system', '⚠️ <strong>Chatbot is under heavy use, please try again later.</strong>', true);
          return;
        }

        if (!finalReply) {
          finalReply = 'I am ready to help! Please ask any question about these lecture notes.';
        }

        contentDiv.innerHTML = renderMarkdown(finalReply);
        typesetElement(contentDiv);
        attachBubbleCopyActions(msgDiv, bubble, finalReply);
        if (streamSources && streamSources.length > 0) {
          appendSourcesFooter(streamSources, bubble);
        }
        attachFeedbackBar(msgDiv, streamReqId);
        container.scrollTop = container.scrollHeight;

        conversationHistory.push({ role: 'assistant', content: finalReply });
        if (conversationHistory.length > 20) {
          conversationHistory = conversationHistory.slice(-20);
        }
        saveConversationHistory();
        return;
      }

      var data = await res.json();
      var reply = '';
      if (data.choices && data.choices[0] && data.choices[0].message) {
        reply = data.choices[0].message.content || '';
      } else {
        reply = 'Received unexpected response format.';
      }

      // Strip safety classifier artifacts if present
      reply = reply.replace(/^UserSafety\s*:\s*safe\s*(\n+|$)/i, '').trim();
      if (!reply) {
        reply = 'I am ready to help! Please ask any question about these lecture notes.';
      }

      conversationHistory.push({ role: 'assistant', content: reply });
      if (conversationHistory.length > 20) {
        conversationHistory = conversationHistory.slice(-20);
      }
      saveConversationHistory();

      // Stream assistant response with transformer typewriter animation
      await new Promise(function (resolve) {
        streamAssistantMessage(reply, data._sources, function () {
          var container = document.getElementById('bn-chatbot-messages');
          var msgs = container ? container.querySelectorAll('.bn-msg.assistant') : [];
          var lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
          if (lastMsg) attachFeedbackBar(lastMsg, data._requestId || reqId);
          resolve();
        });
      });

    } catch (err) {
      hideTypingIndicator();
      console.error('[chatbot] BitsNotes fetch error:', err);
      if (conversationHistory.length > 0 && conversationHistory[conversationHistory.length - 1].role === 'user') {
        conversationHistory.pop();
      }
      saveConversationHistory();
      appendMessage(
        'system',
        '⚠️ <strong>Chatbot is under heavy use, please try again later.</strong>',
        true
      );
    }
  }

  // ─── Event initialization ─────────────────────────────────────────────
  function initEvents() {
    var chatForm = document.getElementById('bn-chatbot-form');
    var inputArea = document.getElementById('bn-chatbot-input');
    var bitsnotesStartBtn = document.getElementById('bn-bitsnotes-start-btn');

    if (bitsnotesStartBtn && !bitsnotesStartBtn.dataset.bnInited) {
      bitsnotesStartBtn.dataset.bnInited = 'true';
      bitsnotesStartBtn.addEventListener('click', function () {
        closeModal();
        openPanel();
      });
    }

    if (chatForm && !chatForm.dataset.bnInited) {
      chatForm.dataset.bnInited = 'true';
      chatForm.addEventListener('submit', handleUserSubmit);
    }

    if (inputArea && !inputArea.dataset.bnInited) {
      inputArea.dataset.bnInited = 'true';
      inputArea.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          handleUserSubmit();
        }
      });

      inputArea.addEventListener('input', function () {
        this.style.height = 'auto';
        this.style.height = Math.min(this.scrollHeight, 130) + 'px';
      });
    }

    // Wide reading view expand toggle
    var expandBtn = document.getElementById('bn-chat-expand-btn');
    if (expandBtn && !expandBtn.dataset.bnInited) {
      expandBtn.dataset.bnInited = 'true';
      expandBtn.addEventListener('click', function (e) {
        e.preventDefault();
        var panel = document.getElementById('bn-chatbot-panel');
        if (panel) {
          var isWide = panel.classList.toggle('wide-mode');
          try {
            sessionStorage.setItem('bn_chat_wide', isWide ? '1' : '0');
          } catch (err) {}
        }
      });
    }

    // Quick Actions Collapsible Toggle
    var quickActionsGroup = document.getElementById('bn-quick-actions-group');
    var quickActionsToggle = document.getElementById('bn-quick-actions-toggle');
    var quickTopBtn = document.getElementById('bn-quick-top-btn');
    var quickCommentsBtn = document.getElementById('bn-quick-comments-btn');

    if (quickActionsToggle && quickActionsGroup && !quickActionsToggle.dataset.bnInited) {
      quickActionsToggle.dataset.bnInited = 'true';
      quickActionsToggle.addEventListener('click', function (e) {
        e.stopPropagation();
        quickActionsGroup.classList.toggle('active');
      });
    }

    if (quickTopBtn && !quickTopBtn.dataset.bnInited) {
      quickTopBtn.dataset.bnInited = 'true';
      quickTopBtn.addEventListener('click', function () {
        window.scrollTo({ top: 0, behavior: 'smooth' });
        if (quickActionsGroup) quickActionsGroup.classList.remove('active');
      });
    }

    if (quickCommentsBtn && !quickCommentsBtn.dataset.bnInited) {
      quickCommentsBtn.dataset.bnInited = 'true';
      quickCommentsBtn.addEventListener('click', function () {
        var commentsEl = document.querySelector('.bn-comments');
        if (commentsEl) {
          commentsEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        if (quickActionsGroup) quickActionsGroup.classList.remove('active');
      });
    }

    var subjectLabel = document.getElementById('bn-chat-subject-label');
    if (subjectLabel) {
      subjectLabel.textContent = getSubjectName();
    }

    // Textbook companion toggle
    var textbookToggle = document.getElementById('bn-textbook-toggle');
    if (textbookToggle) {
      textbookToggle.checked = isTextbookEnabled();
      if (!textbookToggle.dataset.bnInited) {
        textbookToggle.dataset.bnInited = 'true';
        textbookToggle.addEventListener('change', function () {
          setTextbookEnabled(textbookToggle.checked);
        });
      }
    }

    // Warm KaTeX so the first answer typesets instantly
    ensureKaTeX();

    // Fetch BitsNotes user status on init
    fetchBitsNotesUser();
  }

  // Delegated click listener (resilient to Astro ViewTransitions)
  document.addEventListener('click', function (e) {
    // 1. Starter chip click
    var starterChip = e.target.closest('.bn-starter-chip');
    if (starterChip) {
      e.preventDefault();
      var promptText = starterChip.getAttribute('data-prompt');
      if (promptText) {
        var inputEl = document.getElementById('bn-chatbot-input');
        if (inputEl) {
          inputEl.value = promptText;
          handleUserSubmit();
        }
      }
      return;
    }

    // 2. Chatbot FAB
    var fab = e.target.closest('#bn-chatbot-fab');
    if (fab) {
      e.preventDefault();
      var panel = document.getElementById('bn-chatbot-panel');
      if (panel && panel.classList.contains('open')) {
        closePanel();
      } else {
        openPanelWithFreshUser();
      }
      return;
    }

    // 3. Settings button
    var configBtn = e.target.closest('#bn-chat-config-btn');
    if (configBtn) {
      e.preventDefault();
      showSettingsView();
      return;
    }

    // 4. Back button
    var backBtn = e.target.closest('#bn-chat-back-btn');
    if (backBtn) {
      e.preventDefault();
      showChatView();
      return;
    }

    // 5. Close button
    var closeBtn = e.target.closest('#bn-chat-close-btn') || e.target.closest('#bn-chat-close-btn-settings');
    if (closeBtn) {
      e.preventDefault();
      closePanel();
      return;
    }

    // 6. Clear chat button
    var clearChatBtn = e.target.closest('#bn-chat-clear-btn');
    if (clearChatBtn) {
      e.preventDefault();
      clearChat();
      return;
    }

    // 7. Mobile backdrop
    var backdrop = e.target.closest('#bn-chatbot-backdrop');
    if (backdrop) {
      e.preventDefault();
      closePanel();
      return;
    }

    var quickGroup = document.getElementById('bn-quick-actions-group');
    if (quickGroup && !quickGroup.contains(e.target)) {
      quickGroup.classList.remove('active');
    }
  });

  // Keyboard shortcut: Escape to close drawer
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var panel = document.getElementById('bn-chatbot-panel');
      if (panel && panel.classList.contains('open')) {
        closePanel();
      }
    }
  });

  // ─── Selection "Ask AI about this" floating pill ───────────────────────
  var selectionAskBtn = null;
  var pendingSelectedQuote = '';

  function removeSelectionAskBtn() {
    if (selectionAskBtn && selectionAskBtn.parentNode) {
      selectionAskBtn.parentNode.removeChild(selectionAskBtn);
    }
    selectionAskBtn = null;
  }

  function handleLectureSelection() {
    var lectureEl = document.getElementById('lecture-content');
    if (!lectureEl) {
      removeSelectionAskBtn();
      return;
    }
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      removeSelectionAskBtn();
      return;
    }
    var text = sel.toString().trim();
    if (text.length < 10 || text.length > 600) {
      removeSelectionAskBtn();
      return;
    }
    var range = sel.getRangeAt(0);
    var ancestor = range.commonAncestorContainer;
    var anchorEl = ancestor.nodeType === 1 ? ancestor : ancestor.parentElement;
    if (!anchorEl || !lectureEl.contains(anchorEl)) {
      removeSelectionAskBtn();
      return;
    }

    var rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      removeSelectionAskBtn();
      return;
    }

    pendingSelectedQuote = text;
    if (!selectionAskBtn) {
      selectionAskBtn = document.createElement('button');
      selectionAskBtn.type = 'button';
      selectionAskBtn.className = 'bn-selection-ask-btn';
      selectionAskBtn.textContent = '✨ Ask AI';
      selectionAskBtn.addEventListener('mousedown', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      });
      selectionAskBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var quote = pendingSelectedQuote;
        removeSelectionAskBtn();
        openPanelWithFreshUser();
        setTimeout(function () {
          var inputEl = document.getElementById('bn-chatbot-input');
          if (inputEl && quote) {
            inputEl.value = 'Explain this part from the lecture notes:\n> "' + quote + '"\n\n';
            inputEl.style.height = 'auto';
            inputEl.style.height = Math.min(inputEl.scrollHeight, 130) + 'px';
            inputEl.focus();
          }
        }, 120);
      });
      document.body.appendChild(selectionAskBtn);
    }

    var top = Math.max(12, rect.top - 40);
    var left = Math.min(window.innerWidth - 110, Math.max(12, rect.left + rect.width / 2 - 44));
    selectionAskBtn.style.top = top + 'px';
    selectionAskBtn.style.left = left + 'px';
  }

  if (!window.__bnChatbotSelectionBound) {
    window.__bnChatbotSelectionBound = true;
    document.addEventListener('mouseup', function () {
      setTimeout(handleLectureSelection, 10);
    });
    document.addEventListener('mousedown', function (e) {
      if (selectionAskBtn && e.target !== selectionAskBtn) {
        removeSelectionAskBtn();
      }
    });
  }

  // Reset chatbot UI state before Astro view-transition swaps.
  if (!window.__bnChatbotSwapCleanupBound) {
    window.__bnChatbotSwapCleanupBound = true;
    document.addEventListener('astro:before-swap', function () {
      stopActiveStream();
      removeSelectionAskBtn();
      document.body.classList.remove('bn-chatbot-open');
      var panel = document.getElementById('bn-chatbot-panel');
      if (panel) {
        panel.classList.remove('open');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initEvents);
  } else {
    initEvents();
  }
  document.addEventListener('astro:page-load', initEvents);
})();
