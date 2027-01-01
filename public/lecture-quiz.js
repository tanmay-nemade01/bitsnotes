/* ============================================================
   BitsNotes Interactive Lecture Quiz Controller
   ============================================================ */
(function () {
  'use strict';

  function hasSessionHint() {
    var stateEl = document.getElementById('auth-state-data');
    if (stateEl && stateEl.dataset && stateEl.dataset.user) return true;
    try {
      if (sessionStorage.getItem('bitsnotes-user')) return true;
    } catch (e) {}
    return document.cookie.indexOf('__session') !== -1 || document.cookie.indexOf('__rt') !== -1;
  }

  function initQuiz() {
    var root = document.getElementById('bn-lecture-quiz');
    if (!root || root.dataset.quizInited === 'true') return;
    root.dataset.quizInited = 'true';

    var subject = root.dataset.subject || '';
    var lecture = root.dataset.lecture || '';
    var totalQuestions = parseInt(root.dataset.total || '0', 10) || 0;
    var storageKey = 'bitsnotes-quiz:' + subject + '::' + lecture;

    var cards = Array.prototype.slice.call(root.querySelectorAll('.bn-quiz-card'));
    var scoreVal = document.getElementById('bn-quiz-score-val');
    var bestChip = document.getElementById('bn-quiz-best-chip');
    var bestVal = document.getElementById('bn-quiz-best-val');
    var progressFill = document.getElementById('bn-quiz-progress-fill');
    var progressText = document.getElementById('bn-quiz-progress-text');
    var summaryBox = document.getElementById('bn-quiz-summary');
    var summaryTitle = document.getElementById('bn-quiz-summary-title');
    var summarySub = document.getElementById('bn-quiz-summary-sub');
    var retryAllBtn = document.getElementById('bn-quiz-retry-all-btn');
    var retryMistakesBtn = document.getElementById('bn-quiz-retry-mistakes-btn');
    var mistakesCountEl = document.getElementById('bn-quiz-mistakes-count');
    var practicePastBtn = document.getElementById('bn-quiz-practice-mistakes-btn');
    var pastMistakesCountEl = document.getElementById('bn-quiz-past-mistakes-count');
    var resetTopBtn = document.getElementById('bn-quiz-reset-top-btn');
    var modeNotice = document.getElementById('bn-quiz-mode-notice');
    var showAllBtn = document.getElementById('bn-quiz-show-all-btn');

    var activeIndices = null; // null = all questions, Array = subset
    var answered = new Map(); // questionIdx -> { selected, correct }
    var attemptRecorded = false;
    var savedBest = 0;
    var savedWrongIndices = [];

    function readLocal() {
      try {
        return JSON.parse(localStorage.getItem(storageKey) || 'null');
      } catch (e) {
        return null;
      }
    }

    function writeLocal(payload) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(payload));
      } catch (e) {}
    }

    function applyBestUI(best, wrongList) {
      savedBest = Math.max(savedBest, best || 0);
      savedWrongIndices = Array.isArray(wrongList) ? wrongList : savedWrongIndices;

      if (bestChip && bestVal && savedBest > 0) {
        bestVal.textContent = String(savedBest);
        bestChip.classList.remove('hidden');
      }
      if (practicePastBtn && pastMistakesCountEl) {
        if (savedWrongIndices.length > 0 && answered.size === 0) {
          pastMistakesCountEl.textContent = String(savedWrongIndices.length);
          practicePastBtn.classList.remove('hidden');
        } else {
          practicePastBtn.classList.add('hidden');
        }
      }
    }

    var localData = readLocal();
    if (localData) {
      applyBestUI(localData.bestScore || 0, localData.wrongIndices || []);
    }

    if (hasSessionHint() && subject && lecture) {
      fetch('/api/quiz/attempt?subject=' + encodeURIComponent(subject) + '&lecture=' + encodeURIComponent(lecture), {
        credentials: 'same-origin',
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || data.attemptsCount === 0) return;
          var wrong = data.latestAttempt && Array.isArray(data.latestAttempt.wrongIndices)
            ? data.latestAttempt.wrongIndices
            : [];
          applyBestUI(data.bestScore || 0, wrong);
          writeLocal({ bestScore: Math.max(savedBest, data.bestScore || 0), wrongIndices: wrong });
        })
        .catch(function () {});
    }

    function visibleCards() {
      if (!activeIndices) return cards;
      var set = new Set(activeIndices);
      return cards.filter(function (c) {
        return set.has(parseInt(c.dataset.questionIndex || '-1', 10));
      });
    }

    function updateProgress() {
      var vis = visibleCards();
      var total = vis.length;
      var done = 0;
      var correctCount = 0;
      var wrongIndices = [];

      vis.forEach(function (card) {
        var idx = parseInt(card.dataset.questionIndex || '-1', 10);
        var entry = answered.get(idx);
        if (entry) {
          done++;
          if (entry.correct) correctCount++;
          else wrongIndices.push(idx);
        }
      });

      if (scoreVal) scoreVal.textContent = String(correctCount);
      if (mistakesCountEl) mistakesCountEl.textContent = String(wrongIndices.length);
      if (progressFill) {
        progressFill.style.width = (total > 0 ? Math.round((done / total) * 100) : 0) + '%';
      }
      if (progressText) {
        progressText.textContent = done + ' of ' + total + ' answered';
      }
      if (resetTopBtn) {
        if (done > 0) resetTopBtn.classList.remove('hidden');
        else resetTopBtn.classList.add('hidden');
      }
      if (practicePastBtn && done > 0) {
        practicePastBtn.classList.add('hidden');
      }

      if (done === total && total > 0) {
        var pct = Math.round((correctCount / total) * 100);
        if (summaryBox) summaryBox.classList.remove('hidden');
        if (summaryTitle) {
          summaryTitle.textContent = pct === 100
            ? 'Perfect score! ' + correctCount + '/' + total
            : 'Score: ' + correctCount + ' / ' + total + ' (' + pct + '%)';
        }
        if (summarySub) {
          summarySub.textContent = wrongIndices.length === 0
            ? 'Every question answered correctly.'
            : wrongIndices.length + ' question' + (wrongIndices.length === 1 ? '' : 's') + ' missed — review the explanations or retry just your mistakes.';
        }
        if (retryMistakesBtn && mistakesCountEl) {
          if (wrongIndices.length > 0) {
            mistakesCountEl.textContent = String(wrongIndices.length);
            retryMistakesBtn.classList.remove('hidden');
          } else {
            retryMistakesBtn.classList.add('hidden');
          }
        }

        if (!attemptRecorded && !activeIndices) {
          attemptRecorded = true;
          var newBest = Math.max(savedBest, correctCount);
          writeLocal({ bestScore: newBest, wrongIndices: wrongIndices });
          applyBestUI(newBest, wrongIndices);

          if (hasSessionHint() && subject && lecture) {
            fetch('/api/quiz/attempt', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subject: subject,
                lecture: lecture,
                score: correctCount,
                total: totalQuestions,
                wrongIndices: wrongIndices,
              }),
            })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (res) {
                if (res && typeof res.bestScore === 'number') {
                  applyBestUI(res.bestScore, wrongIndices);
                }
              })
              .catch(function () {});
          }
        }
      } else {
        if (summaryBox) summaryBox.classList.add('hidden');
      }
    }

    function resetQuiz(subsetIndices) {
      activeIndices = Array.isArray(subsetIndices) && subsetIndices.length > 0 ? subsetIndices : null;
      answered.clear();
      attemptRecorded = false;

      var subsetSet = activeIndices ? new Set(activeIndices) : null;
      cards.forEach(function (card) {
        var idx = parseInt(card.dataset.questionIndex || '-1', 10);
        var show = !subsetSet || subsetSet.has(idx);
        card.classList.toggle('hidden', !show);
        card.removeAttribute('data-state');
        var opts = card.querySelectorAll('.bn-quiz-opt');
        opts.forEach(function (btn) {
          btn.disabled = false;
          btn.classList.remove('is-correct', 'is-wrong');
        });
        var exp = card.querySelector('[data-explanation]');
        if (exp) exp.classList.add('hidden');
      });

      if (modeNotice) {
        modeNotice.classList.toggle('hidden', !activeIndices);
      }

      updateProgress();
      applyBestUI(savedBest, savedWrongIndices);
    }

    cards.forEach(function (card) {
      var qIdx = parseInt(card.dataset.questionIndex || '-1', 10);
      var answerIdx = parseInt(card.dataset.answerIndex || '-1', 10);
      var opts = Array.prototype.slice.call(card.querySelectorAll('.bn-quiz-opt'));
      var exp = card.querySelector('[data-explanation]');

      opts.forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (answered.has(qIdx)) return;
          var picked = parseInt(btn.dataset.optionIndex || '-1', 10);
          var isCorrect = picked === answerIdx;

          answered.set(qIdx, { selected: picked, correct: isCorrect });
          card.setAttribute('data-state', isCorrect ? 'correct' : 'wrong');

          opts.forEach(function (o) {
            var oIdx = parseInt(o.dataset.optionIndex || '-1', 10);
            o.disabled = true;
            if (oIdx === answerIdx) {
              o.classList.add('is-correct');
            } else if (oIdx === picked && !isCorrect) {
              o.classList.add('is-wrong');
            }
          });

          if (exp) exp.classList.remove('hidden');
          updateProgress();
        });
      });
    });

    if (retryAllBtn) {
      retryAllBtn.addEventListener('click', function () { resetQuiz(null); });
    }
    if (resetTopBtn) {
      resetTopBtn.addEventListener('click', function () { resetQuiz(null); });
    }
    if (showAllBtn) {
      showAllBtn.addEventListener('click', function () { resetQuiz(null); });
    }
    if (retryMistakesBtn) {
      retryMistakesBtn.addEventListener('click', function () {
        var wrong = [];
        answered.forEach(function (v, k) {
          if (!v.correct) wrong.push(k);
        });
        if (wrong.length > 0) resetQuiz(wrong);
      });
    }
    if (practicePastBtn) {
      practicePastBtn.addEventListener('click', function () {
        if (savedWrongIndices.length > 0) resetQuiz(savedWrongIndices.slice());
      });
    }

    updateProgress();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initQuiz);
  } else {
    initQuiz();
  }
  document.addEventListener('astro:page-load', initQuiz);
})();
