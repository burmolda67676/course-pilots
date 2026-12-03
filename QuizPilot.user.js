// ==UserScript==
// @name         QuizPilot
// @namespace    https://open.etu.ru/courses/course-v1:kafedra-fiziki+
// @version      1.0.0
// @description  Автопилот вопросов и переходов для курса физики
// @author       QuizPilot
// @match        https://open.etu.ru/courses/course-v1:kafedra-fiziki+*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
    'use strict';

    const CONFIG = {
        panelId: 'quizpilot-panel',
        configTimeoutMs: 2500,
        domTimeoutMs: 15000,
        pollIntervalMs: 250,
        resultDelayMs: 900,
        betweenAttemptsMs: 400,
        seekOffset: 0,
        finalJumpSeconds: 1,
        finalNextDelayMs: 2000,
        autoplayTimeoutMs: 20000,
        autoplayScrollOffsetPx: 320,
        rutubeNextDelayMs: 3000,
        autoStartBruteForce: true,
        stopOnFirstCorrect: true,
        debug: true,
    };


    const log = {
        info: (...args) => console.log('%c[QuizPilot]', 'color:#8b5cf6;font-weight:700', ...args),
        ok: (...args) => console.log('%c[QuizPilot] OK', 'color:#22c55e;font-weight:700', ...args),
        warn: (...args) => console.warn('[QuizPilot]', ...args),
        debug: (...args) => CONFIG.debug && console.log('%c[QuizPilot] debug', 'color:#38bdf8', ...args),
    };

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const questions = [];
    const textInputTimers = new WeakMap();
    let currentQuestionIndex = 0;
    let isCollapsed = true;
    let autoBruteEnabled = CONFIG.autoStartBruteForce;
    let finalState = 'idle'; // idle | waiting | done | error
    let finalTransitionClicked = false;
    let muteGuardInstalled = false;
    let softRestartRunning = false;
    let telemetryTimer = 0;

    async function waitFor(getValue, timeoutMs, description) {
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeoutMs) {
            const value = getValue();
            if (value) return value;
            await sleep(CONFIG.pollIntervalMs);
        }
        throw new Error(`Не дождались: ${description}`);
    }

    async function startVideoAutomatically() {
        try {
            const video = await waitFor(() => {
                const videos = [...document.querySelectorAll('video')];
                return videos.find(item => item.offsetParent !== null) || videos[0] || null;
            }, CONFIG.autoplayTimeoutMs, 'видео для автозапуска');

            video.playsInline = true;
            video.muted = true;
            video.defaultMuted = true;
            await video.play();
            log.ok('Видео запущено автоматически без звука');
            await sleep(350);
            window.scrollBy({ top: CONFIG.autoplayScrollOffsetPx, behavior: 'smooth' });
        } catch (error) {
            log.warn('Safari не разрешил автоматический запуск видео', error);
        }
    }

    function keepVideosMuted() {
        if (muteGuardInstalled) return;
        muteGuardInstalled = true;
        const mute = video => {
            if (!(video instanceof HTMLVideoElement)) return;
            video.defaultMuted = true;
            video.muted = true;
        };
        document.querySelectorAll('video').forEach(mute);
        document.addEventListener('volumechange', event => mute(event.target), true);
        new MutationObserver(mutations => {
            mutations.forEach(mutation => mutation.addedNodes.forEach(node => {
                if (!(node instanceof Element)) return;
                if (node.matches('video')) mute(node);
                node.querySelectorAll?.('video').forEach(mute);
            }));
        }).observe(document.documentElement, { childList: true, subtree: true });
    }

    function findRutubeFrame() {
        return [...document.querySelectorAll('iframe')].find(frame => {
            try {
                if (frame.offsetParent === null) return false;
                const rawSource = frame.getAttribute('src') || frame.getAttribute('data-src') || '';
                if (!/rutube/i.test(rawSource) && !/rutube/i.test(frame.title || '')) return false;
                if (!frame.getAttribute('src') && frame.getAttribute('data-src')) frame.src = frame.getAttribute('data-src');
                const url = new URL(frame.src || rawSource, location.href);
                return /rutube/i.test(url.hostname) || /rutube/i.test(rawSource);
            } catch (_) {
                return false;
            }
        }) || null;
    }

    function isCourseHomePage() {
        return /^\/courses\/course-v1:kafedra-fiziki\+[^/]+\/course\/?$/i.test(location.pathname);
    }

    async function detectPageMedia() {
        const deadline = Date.now() + CONFIG.autoplayTimeoutMs;
        let htmlVideoFoundAt = 0;
        while (Date.now() < deadline) {
            const rutube = findRutubeFrame();
            if (rutube) return { type: 'rutube', element: rutube };
            const video = [...document.querySelectorAll('video')].find(item => item.offsetParent !== null) || null;
            if (video) {
                if (!htmlVideoFoundAt) htmlVideoFoundAt = Date.now();
                if (Date.now() - htmlVideoFoundAt >= 1200) return { type: 'html5', element: video };
            }
            await sleep(CONFIG.pollIntervalMs);
        }
        return { type: 'unknown', element: null };
    }

    async function runRutubeAutopilot(frame) {
        if (finalTransitionClicked) return;
        frame.setAttribute('allow', `${frame.getAttribute('allow') || ''}; autoplay`);
        const rutubeUrl = new URL(frame.src, location.href);
        const rutubeOrigin = rutubeUrl.origin;
        const needsReload = rutubeUrl.searchParams.get('autoplay') !== 'true'
            || rutubeUrl.searchParams.get('autostartmute') !== 'true';
        rutubeUrl.searchParams.set('autoplay', 'true');
        rutubeUrl.searchParams.set('autostartmute', 'true');
        if (needsReload) {
            const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
            frame.src = rutubeUrl.toString();
            await Promise.race([loaded, sleep(2500)]);
        }
        const send = type => frame.contentWindow?.postMessage(JSON.stringify({ type, data: {} }), rutubeOrigin);
        const start = () => {
            send('player:mute');
            send('player:play');
        };

        const onMessage = event => {
            if (event.source !== frame.contentWindow) return;
            try {
                const message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
                if (message?.type === 'player:ready') start();
            } catch (_) {}
        };
        window.addEventListener('message', onMessage);

        // Команды повторяются: ready мог прийти до загрузки userscript.
        start();
        setTimeout(start, 500);
        setTimeout(start, 1200);
        frame.scrollIntoView({ behavior: 'smooth', block: 'center' });
        await sleep(CONFIG.rutubeNextDelayMs);
        window.removeEventListener('message', onMessage);

        if (finalTransitionClicked) return;
        const nativeNext = findNativeNextControl();
        if (!nativeNext) {
            log.warn('После Rutube не найдена активная кнопка «Дальше»');
            return;
        }
        finalTransitionClicked = true;
        clickNextAndEnsureRestart(nativeNext);
        log.ok('Rutube запущен; через 3 секунды нажата кнопка «Дальше»');
    }

    function getActiveSliceSignature() {
        const selectedTab = document.querySelector('[role="tab"][aria-selected="true"], .sequence-nav .active, .sequence-nav-button.active');
        const visibleIframe = [...document.querySelectorAll('iframe')].find(item => item.offsetParent !== null);
        const visibleVideo = [...document.querySelectorAll('video')].find(item => item.offsetParent !== null);
        const visibleProblem = [...document.querySelectorAll('[data-problem-id]')].find(item => item.offsetParent !== null);
        return [
            selectedTab?.textContent?.trim() || '',
            visibleIframe?.getAttribute('src') || visibleIframe?.getAttribute('data-src') || '',
            visibleVideo?.currentSrc || visibleVideo?.src || '',
            visibleProblem?.getAttribute('data-problem-id') || '',
        ].join('|');
    }

    async function softRestartForActiveSlice() {
        if (softRestartRunning) return;
        softRestartRunning = true;
        questions.forEach(question => {
            question.bruteState.runId += 1;
            question.bruteState.cancelRequested = true;
        });
        questions.length = 0;
        currentQuestionIndex = 0;
        finalState = 'idle';
        finalTransitionClicked = false;
        document.getElementById(CONFIG.panelId)?.remove();
        try {
            await init();
        } finally {
            softRestartRunning = false;
        }
    }

    function clickNextAndEnsureRestart(control) {
        const previousSignature = getActiveSliceSignature();
        control.click();
        (async () => {
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
                await sleep(250);
                const currentSignature = getActiveSliceSignature();
                if (currentSignature && currentSignature !== previousSignature) {
                    await sleep(350);
                    await softRestartForActiveSlice();
                    return;
                }
            }
            log.warn('После «Дальше» активный блок не изменился; перезагрузка страницы отменена');
        })();
    }

    function getProblemById(problemId) {
        return document.querySelector(`[data-problem-id*="${CSS.escape(String(problemId))}"]`);
    }

    async function loadQuestions() {
        let config = null;
        const configDeadline = Date.now() + CONFIG.configTimeoutMs;
        while (Date.now() < configDeadline) {
            const courseWidgetKey = ['In', 'Video', 'Quiz', 'XBlock'].join('');
            config = window[courseWidgetKey]?.config || null;
            if (config) break;
            await sleep(CONFIG.pollIntervalMs);
        }
        if (!config) {
            log.info('Конфигурации вопросов нет — страница считается видео без вопросов');
            return;
        }

        const configuredProblemIds = Object.values(config).flatMap(markers => Object.values(markers));
        if (!configuredProblemIds.length) {
            log.info('Список вопросов пуст — сразу переходим в финал');
            return;
        }

        const problemDeadline = Date.now() + Math.min(CONFIG.domTimeoutMs, 5000);
        while (Date.now() < problemDeadline) {
            if (configuredProblemIds.some(problemId => getProblemById(problemId))) break;
            await sleep(CONFIG.pollIntervalMs);
        }
        if (!configuredProblemIds.some(problemId => getProblemById(problemId))) {
            log.info('Старая конфигурация вопросов не относится к активному блоку');
            return;
        }

        for (const [videoOrder, [videoId, markers]] of Array.from(Object.entries(config).entries())) {
            for (const [markerOrder, [time, problemId]] of Array.from(Object.entries(markers).entries())) {
                const problem = getProblemById(problemId);
                if (!problem) {
                    log.warn(`Вопрос ${problemId} указан в конфигурации, но не найден на странице`);
                    continue;
                }

                const radioInputs = [...problem.querySelectorAll('input[type="radio"]')];
                const checkboxInputs = [...problem.querySelectorAll('input[type="checkbox"]')];
                const textInputs = [...problem.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="number"], input[type="search"]')];
                const questionType = radioInputs.length ? 'radio' : checkboxInputs.length ? 'checkbox' : textInputs.length ? 'text' : 'unknown';
                const inputs = questionType === 'radio' ? radioInputs : checkboxInputs;
                const options = inputs.map(input => {
                    const label = problem.querySelector(`label[for="${CSS.escape(input.id)}"]`);
                    return { value: input.value, text: label?.textContent.trim() || input.parentElement?.textContent.trim() || '' };
                });

                const allCombinations = [];
                if (questionType === 'checkbox') {
                    for (let mask = 1; mask < (1 << options.length); mask++) {
                        const combination = [];
                        for (let index = 0; index < options.length; index++) {
                            if (mask & (1 << index)) combination.push(index);
                        }
                        allCombinations.push(combination);
                    }
                    // Для multiple choice сначала проверяем пары, затем более
                    // крупные комбинации. Одиночные ответы оставляем напоследок.
                    allCombinations.sort((a, b) => {
                        const aOrder = a.length === 1 ? Number.MAX_SAFE_INTEGER : a.length;
                        const bOrder = b.length === 1 ? Number.MAX_SAFE_INTEGER : b.length;
                        return aOrder - bOrder;
                    });
                }

                const radioOrder = [];
                if (questionType === 'radio') {
                    if (options.length >= 2) radioOrder.push(1);
                    if (options.length >= 3) radioOrder.push(2);
                    for (let index = 0; index < options.length; index++) {
                        if (index !== 1 && index !== 2) radioOrder.push(index);
                    }
                }

                questions.push({
                    videoId,
                    videoOrder: Number(videoOrder),
                    markerOrder: Number(markerOrder),
                    time: Number(time),
                    problemId,
                    question: problem.querySelector('legend')?.textContent.trim() || 'Без названия',
                    options,
                    questionType,
                    bruteState: {
                        isRunning: false,
                        manualBusy: false,
                        cancelRequested: false,
                        runId: 0,
                        results: [],
                        foundCorrect: false,
                        correctCombinations: [],
                        allCombinations,
                        radioOrder,
                    },
                });
            }
        }

        questions.sort((a, b) => a.videoOrder - b.videoOrder || a.time - b.time || a.markerOrder - b.markerOrder);
        if (!questions.length) log.info('Доступных вопросов не найдено');
    }

    function getProblem(question) {
        return question ? getProblemById(question.problemId) : null;
    }

    function getVideoForQuestion(question) {
        const videos = [...document.querySelectorAll('video')];
        if (videos.length <= 1) return videos[0] || null;
        if (!question) return videos.find(video => video.offsetParent !== null) || videos[0];
        const videoMarker = document.querySelector(`[data-videoid="${CSS.escape(String(question.videoId))}"]`);
        return videoMarker?.closest('.xblock')?.querySelector('video') || videos[0];
    }

    function showProblem(problem, scroll = true) {
        if (!problem) return;
        const host = problem.closest('.in-video-problem-wrapper');
        document.querySelectorAll('.qp-overlay-host').forEach(element => {
            if (element !== host) element.classList.remove('qp-overlay-host');
        });
        document.querySelectorAll('.qp-overlay-question').forEach(element => {
            if (element !== problem) element.classList.remove('qp-overlay-question');
        });
        if (host) {
            host.hidden = false;
            host.classList.add('qp-overlay-host');
            problem.classList.add('qp-overlay-question');
        }
        problem.hidden = false;
        problem.style.removeProperty('display');
        problem.style.removeProperty('visibility');
        let parent = problem.parentElement;
        for (let depth = 0; depth < 5 && parent; depth++, parent = parent.parentElement) parent.hidden = false;
        if (scroll) problem.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function clearQuestionOverlay() {
        document.querySelectorAll('.qp-overlay-host').forEach(element => element.classList.remove('qp-overlay-host'));
        document.querySelectorAll('.qp-overlay-question').forEach(element => element.classList.remove('qp-overlay-question'));
    }

    async function seekVideo(video, time) {
        if (!video) throw new Error('Видео не найдено');
        if (video.readyState < 1) {
            await new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true }));
        }
        video.currentTime = Math.max(0, time + CONFIG.seekOffset);
    }

    function selectRadio(problem, index) {
        const input = problem.querySelectorAll('input[type="radio"]')[index];
        if (!input) return false;
        input.click();
        if (!input.checked) {
            input.checked = true;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
    }

    function selectCheckboxes(problem, indices) {
        const wanted = new Set(indices);
        [...problem.querySelectorAll('input[type="checkbox"]')].forEach((input, index) => {
            if (input.checked !== wanted.has(index)) input.click();
            if (input.checked !== wanted.has(index)) {
                input.checked = wanted.has(index);
                input.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });
        return true;
    }

    function submitAnswer(problem) {
        const button = problem.querySelector('.submit-attempt-container .submit');
        if (!button || button.disabled) return false;
        button.click();
        return true;
    }

    function checkResult(problem) {
        // На этой версии Open edX итоговый блок использует именно классы
        // .correct / .incorrect без обязательного .status.
        if (problem.querySelector('.status.correct, .correct, .is-correct')) return 'correct';
        if (problem.querySelector('.status.incorrect, .incorrect, .is-incorrect')) return 'incorrect';
        return 'unknown';
    }

    function findContinueButton(problem) {
        const container = problem.closest('.xblock, .vert-mod') || problem.parentElement;
        const selectors = 'button, a, [role="button"], input[type="button"], input[type="submit"], .continue, .continue-button';
        const candidates = [...new Set([
            ...problem.querySelectorAll(selectors),
            ...(container ? container.querySelectorAll(selectors) : []),
            ...document.querySelectorAll(selectors),
        ])];
        return candidates.find(element => {
            const text = (element.textContent || element.value || '').trim();
            const hidden = element.offsetParent === null || getComputedStyle(element).visibility === 'hidden';
            const disabled = element.disabled || element.getAttribute('aria-disabled') === 'true';
            const belongsToQuizPilot = Boolean(element.closest(`#${CONFIG.panelId}`));
            return /continue|продолжить/i.test(text) && !hidden && !disabled && !belongsToQuizPilot;
        }) || null;
    }

    async function clickContinue(problem, question, runId) {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
            if (isCancelled(question, runId)) return false;
            const button = findContinueButton(problem);
            if (button) {
                button.click();
                log.ok('Нажата штатная кнопка Continue');
                return true;
            }
            await sleep(100);
            if (isCancelled(question, runId)) return false;
        }
        log.warn('Правильный ответ найден, но кнопка Continue не появилась за 15 секунд');
        return false;
    }

    function scheduleNextQuestion(question) {
        const nextIndex = questions.indexOf(question) + 1;
        if (nextIndex <= 0) return;
        if (nextIndex >= questions.length) {
            setTimeout(() => finishAndGoNext(), 350);
            return;
        }
        setTimeout(async () => {
            const nextQuestion = questions[nextIndex];
            await goToQuestion(nextIndex);
            if (autoBruteEnabled && (nextQuestion.questionType === 'radio' || nextQuestion.questionType === 'checkbox')) {
                bruteForceQuestion(nextQuestion);
            } else {
                log.info('Следующий вопрос требует ручного ввода — автоперебор остановлен');
                updatePanel();
            }
        }, 350);
    }

    async function continueTextQuestion(question) {
        const state = question.bruteState;
        if (state.manualBusy) return;
        const problem = getProblem(question);
        if (!problem) return;
        state.manualBusy = true;
        updatePanel();
        try {
            let continueButton = findContinueButton(problem);
            if (!continueButton) {
                if (!submitAnswer(problem)) {
                    log.warn('Введите ответ: кнопка отправки пока недоступна');
                    return;
                }
                await sleep(CONFIG.resultDelayMs);
                continueButton = findContinueButton(problem);
            }

            if (!continueButton) {
                log.warn('Continue не появился — возможно, введён неверный ответ');
                return;
            }

            continueButton.click();
            log.ok('Ручной ответ отправлен, Continue нажат');
            scheduleNextQuestion(question);
        } finally {
            state.manualBusy = false;
            updatePanel();
        }
    }

    function armTextAutoContinue(question) {
        const problem = getProblem(question);
        if (!problem) return;
        const fields = [...problem.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="number"], input[type="search"]')];
        fields.forEach(field => {
            if (field.dataset.quizpilotAutoContinue === '1') return;
            field.dataset.quizpilotAutoContinue = '1';
            field.addEventListener('input', () => {
                const oldTimer = textInputTimers.get(field);
                if (oldTimer) clearTimeout(oldTimer);
                if (!String(field.value || '').trim()) return;
                const timer = setTimeout(() => {
                    textInputTimers.delete(field);
                    continueTextQuestion(question);
                }, 1500);
                textInputTimers.set(field, timer);
            });
        });
    }

    function clearDecorations(problem) {
        if (!problem) return;
        problem.classList.remove('qp-active', 'qp-correct', 'qp-incorrect');
        problem.querySelectorAll('.qp-result').forEach(element => element.remove());
        problem.querySelectorAll('label').forEach(label => label.classList.remove('qp-answer'));
    }

    function decorateResult(problem, question, combination, success, text) {
        clearDecorations(problem);
        problem.classList.add(success ? 'qp-correct' : 'qp-incorrect');
        if (success) {
            const selector = question.questionType === 'radio' ? 'input[type="radio"]' : 'input[type="checkbox"]';
            const inputs = problem.querySelectorAll(selector);
            combination.forEach(index => problem.querySelector(`label[for="${CSS.escape(inputs[index]?.id || '')}"]`)?.classList.add('qp-answer'));
        }
        const result = document.createElement('div');
        result.className = `qp-result ${success ? 'success' : 'failure'}`;
        result.textContent = text;
        problem.appendChild(result);
    }

    function isCancelled(question, runId) {
        return question.bruteState.cancelRequested || question.bruteState.runId !== runId;
    }

    function requestStop(question) {
        if (!question?.bruteState.isRunning) return;
        question.bruteState.cancelRequested = true;
        log.info(`Остановка перебора: «${question.question}»`);
        updatePanel();
    }

    async function bruteForceQuestion(question) {
        const state = question.bruteState;
        if (state.isRunning) {
            requestStop(question);
            return;
        }

        const problem = getProblem(question);
        if (!problem || !['radio', 'checkbox'].includes(question.questionType)) return;
        const runId = ++state.runId;
        Object.assign(state, { isRunning: true, cancelRequested: false, results: [], foundCorrect: false, correctCombinations: [] });
        clearDecorations(problem);
        showProblem(problem);
        updatePanel();

        const attempts = question.questionType === 'radio'
            ? state.radioOrder.map(index => [index])
            : state.allCombinations;

        try {
            for (const combination of attempts) {
                if (isCancelled(question, runId)) break;
                question.questionType === 'radio'
                    ? selectRadio(problem, combination[0])
                    : selectCheckboxes(problem, combination);

                // Последняя проверка непосредственно перед отправкой.
                if (isCancelled(question, runId)) break;
                let submitted = false;
                for (let retry = 0; retry < 12 && !submitted; retry++) {
                    if (isCancelled(question, runId)) break;
                    submitted = submitAnswer(problem);
                    if (!submitted) {
                        await sleep(250);
                        if (isCancelled(question, runId)) break;
                    }
                }
                if (isCancelled(question, runId)) break;
                if (!submitted) {
                    log.warn('Кнопка отправки не появилась за 3 секунды');
                    break;
                }

                await sleep(CONFIG.resultDelayMs);
                // Обязательная проверка сразу после await.
                if (isCancelled(question, runId)) break;

                const result = checkResult(problem);
                state.results.push({ combination: [...combination], result });
                if (result === 'correct') {
                    state.foundCorrect = true;
                    state.correctCombinations.push([...combination]);
                    if (CONFIG.stopOnFirstCorrect) break;
                }

                await sleep(CONFIG.betweenAttemptsMs);
                // Обязательная проверка сразу после await.
                if (isCancelled(question, runId)) break;
                updatePanel();
            }

            if (isCancelled(question, runId)) {
                log.info('Перебор остановлен без финальной повторной отправки');
                return;
            }

            const best = state.correctCombinations[0];
            if (best) {
                // Правильный ответ уже отправлен в цикле: повторно не отправляем
                // и не рисуем напоминание, а нажимаем штатный Continue.
                if (isCancelled(question, runId)) return;
                const continued = await clickContinue(problem, question, runId);
                if (isCancelled(question, runId)) return;
                if (continued) {
                    scheduleNextQuestion(question);
                } else if (autoBruteEnabled) {
                    // Сайт иногда дорисовывает Continue очень поздно. AUTO не
                    // выключаем: делаем ещё одну фоновую попытку и едем дальше.
                    setTimeout(async () => {
                        if (isCancelled(question, runId) || !autoBruteEnabled) return;
                        const lateContinue = await clickContinue(problem, question, runId);
                        if (lateContinue && !isCancelled(question, runId)) scheduleNextQuestion(question);
                    }, 1000);
                }
            } else {
                decorateResult(problem, question, [], false, `Правильный ответ не найден. Проверено: ${state.results.length}`);
            }
        } finally {
            if (state.runId === runId) {
                state.isRunning = false;
                state.cancelRequested = false;
            }
            updatePanel();
        }
    }

    async function goToQuestion(index) {
        if (index < 0 || index >= questions.length) return;
        currentQuestionIndex = index;
        finalState = 'idle';
        finalTransitionClicked = false;
        const question = questions[index];
        const problem = getProblem(question);
        if (!problem) return;
        showProblem(problem);
        try {
            const video = getVideoForQuestion(question);
            const wasPlaying = video && !video.paused;
            await seekVideo(video, question.time);
            if (wasPlaying && video.paused) await video.play().catch(() => {});
        } catch (error) {
            log.warn('Не удалось перемотать видео', error);
        }
        problem.classList.add('qp-active');
        setTimeout(() => problem.classList.remove('qp-active'), 2500);
        updatePanel();
        if (question.questionType === 'text') armTextAutoContinue(question);
    }

    function findNativeNextControl() {
        const labels = [...document.querySelectorAll('.sequence-nav-button-label')];
        const label = labels.find(element => /дальше|далее|next/i.test(element.textContent.trim())) || labels.at(-1);
        if (!label) return null;
        const control = label.closest('button, a') || label;
        if (control.matches(':disabled, [aria-disabled="true"]')) return null;
        return control;
    }

    async function finishAndGoNext() {
        if (finalState === 'waiting' || finalTransitionClicked) return;
        clearQuestionOverlay();
        const question = questions[currentQuestionIndex];
        let video = getVideoForQuestion(question);
        if (!video) {
            try {
                video = await waitFor(() => getVideoForQuestion(question), CONFIG.autoplayTimeoutMs, 'видео для финала');
            } catch (error) {
                log.warn(error.message || error);
            }
        }
        if (!video) {
            finalState = 'error';
            updatePanel();
            return;
        }

        finalState = 'waiting';
        updatePanel();
        try {
            if (video.readyState < 1) await new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true }));
            if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error('Длительность видео ещё недоступна');
            video.currentTime = Math.max(0, video.duration - CONFIG.finalJumpSeconds);
            await video.play().catch(() => {});
            await sleep(CONFIG.finalNextDelayMs);
            if (finalTransitionClicked) return;
            const nativeNext = findNativeNextControl();
            if (!nativeNext) throw new Error('Не найдена активная кнопка «Дальше»');
            finalTransitionClicked = true; // ставим до click, чтобы исключить повторный переход
            clickNextAndEnsureRestart(nativeNext);
            finalState = 'done';
            log.ok('Нажата штатная кнопка Open edX «Дальше»');
        } catch (error) {
            finalState = 'error';
            log.warn(error.message || error);
        }
        updatePanel();
    }

    function navigate(direction) {
        if (direction < 0) return goToQuestion(Math.max(0, currentQuestionIndex - 1));
        if (currentQuestionIndex < questions.length - 1) return goToQuestion(currentQuestionIndex + 1);
        return finishAndGoNext();
    }

    function formatTime(seconds) {
        const value = Math.max(0, Math.floor(seconds || 0));
        return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
    }

    function getQuestionStateText(question) {
        if (!question) return 'Нет вопроса';
        if (question.bruteState.cancelRequested) return 'Остановка';
        if (question.bruteState.isRunning) return `Перебор · ${question.bruteState.results.length}`;
        if (question.bruteState.manualBusy) return 'Проверка ввода';
        if (question.questionType === 'text') return 'Ожидает ввод';
        if (question.bruteState.foundCorrect) return 'Ответ найден';
        if (question.bruteState.results.length) return `Проверено · ${question.bruteState.results.length}`;
        return autoBruteEnabled ? 'AUTO готов' : 'AUTO выключен';
    }

    function updateTelemetry() {
        const panel = document.getElementById(CONFIG.panelId);
        const question = questions[currentQuestionIndex];
        if (!panel || !question) return;
        const video = getVideoForQuestion(question);
        const time = formatTime(video?.currentTime || 0);
        panel.querySelectorAll('.qp-live-state').forEach(element => { element.textContent = `Состояние: ${getQuestionStateText(question)}`; });
        panel.querySelectorAll('.qp-live-time').forEach(element => { element.textContent = `Таймкод: ${time}`; });
    }

    function ensureTelemetryTimer() {
        if (telemetryTimer) return;
        telemetryTimer = window.setInterval(updateTelemetry, 500);
    }

    function button(label, className, onClick, disabled = false) {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = `qp-btn ${className || ''}`;
        element.textContent = label;
        element.disabled = disabled;
        element.addEventListener('click', onClick);
        return element;
    }

    function renderBruteButton(question, compact = false) {
        const supported = question.questionType === 'radio' || question.questionType === 'checkbox';
        if (question.questionType === 'text') {
            return button(
                question.bruteState.manualBusy ? 'Проверяю…' : 'Продолжить',
                'primary',
                () => continueTextQuestion(question),
                question.bruteState.manualBusy
            );
        }
        if (!supported) return button(compact ? 'Нет теста' : 'Вопрос не поддерживается', 'ghost', () => {}, true);
        const running = question.bruteState.isRunning;
        return button(
            running ? (question.bruteState.cancelRequested ? 'Останавливаю…' : '■ Стоп') : (compact ? 'Перебор' : 'Перебрать ответы'),
            running ? 'danger' : 'accent',
            () => running ? requestStop(question) : bruteForceQuestion(question),
            running && question.bruteState.cancelRequested
        );
    }

    function toggleAutoBrute(question) {
        autoBruteEnabled = !autoBruteEnabled;
        if (!autoBruteEnabled && question.bruteState.isRunning) requestStop(question);
        if (autoBruteEnabled && !question.bruteState.isRunning && (question.questionType === 'radio' || question.questionType === 'checkbox')) {
            bruteForceQuestion(question);
        }
        updatePanel();
    }

    async function forceRestartAuto() {
        autoBruteEnabled = true;
        questions.forEach(question => {
            question.bruteState.runId += 1;
            question.bruteState.isRunning = false;
            question.bruteState.cancelRequested = false;
            question.bruteState.manualBusy = false;
        });
        const question = questions[currentQuestionIndex];
        await goToQuestion(currentQuestionIndex);
        await sleep(500);
        if (question.questionType === 'radio' || question.questionType === 'checkbox') {
            bruteForceQuestion(question);
        } else if (question.questionType === 'text') {
            armTextAutoContinue(question);
        }
        updatePanel();
    }

    function updatePanel() {
        const panel = document.getElementById(CONFIG.panelId);
        if (!panel || !questions.length) return;
        const question = questions[currentQuestionIndex];
        const typeNames = { radio: 'Один вариант', checkbox: 'Несколько вариантов', text: 'Поле ввода', unknown: 'Неизвестный' };
        const currentTypeName = typeNames[question.questionType] || question.questionType;
        panel.classList.toggle('collapsed', isCollapsed);
        panel.replaceChildren();

        const header = document.createElement('div');
        header.className = 'qp-header';
        header.innerHTML = `<div class="qp-brand"><div><b>QuizPilot</b><small>автопилот вопросов</small></div></div><span class="qp-auto-state ${autoBruteEnabled ? 'on' : ''}">AUTO ${autoBruteEnabled ? 'ВКЛ' : 'ВЫКЛ'}</span><span class="qp-count">${currentQuestionIndex + 1} / ${questions.length}</span>`;
        const compact = document.createElement('div');
        compact.className = 'qp-compact';
        compact.append(
            button('‹', 'ghost square', () => navigate(-1)),
            button(currentQuestionIndex === questions.length - 1 ? 'Финал' : 'Дальше', 'ghost', () => navigate(1), finalState === 'waiting' || finalTransitionClicked),
            renderBruteButton(question, true),
            button('↻ FORCE AUTO', 'primary', () => forceRestartAuto())
        );
        const windowControls = document.createElement('div');
        windowControls.className = 'qp-window-controls';
        windowControls.append(
            button(isCollapsed ? '+' : '−', 'ghost square', () => { isCollapsed = !isCollapsed; updatePanel(); }),
            button('×', 'ghost square', () => { panel.style.display = 'none'; })
        );
        header.append(compact, windowControls);
        panel.append(header);

        const miniType = document.createElement('div');
        miniType.className = 'qp-mini-type';
        miniType.innerHTML = `<span>Тип: ${currentTypeName}</span><span class="qp-live-state"></span><span class="qp-live-time"></span>`;
        panel.append(miniType);

        const body = document.createElement('div');
        body.className = 'qp-body';
        const type = question.questionType === 'checkbox' ? 'Несколько ответов' : question.questionType === 'text' ? 'Ручной ввод' : 'Один ответ';
        body.innerHTML = `
            <div class="qp-meta"><span>${formatTime(question.time)}</span><span>${type}</span></div>
            <div class="qp-title"></div>
            <div class="qp-progress"><i style="width:${((currentQuestionIndex + 1) / questions.length) * 100}%"></i></div>`;
        body.querySelector('.qp-title').textContent = question.question;

        const options = document.createElement('div');
        options.className = 'qp-options';
        const correct = new Set(question.bruteState.correctCombinations[0] || []);
        question.options.forEach((option, index) => {
            const row = document.createElement('div');
            row.className = correct.has(index) ? 'correct' : '';
            row.textContent = `${index + 1}. ${option.text}`;
            options.append(row);
        });
        body.append(options);

        const status = document.createElement('div');
        status.className = 'qp-status';
        if (question.bruteState.isRunning) status.textContent = question.bruteState.cancelRequested ? 'Останавливаем после текущего ожидания…' : `Идёт перебор · проверено ${question.bruteState.results.length}`;
        else if (question.bruteState.foundCorrect) status.textContent = `Ответ найден · проверено ${question.bruteState.results.length}`;
        else if (question.bruteState.results.length) status.textContent = `Ответ не найден · проверено ${question.bruteState.results.length}`;
        else if (question.questionType === 'text') status.textContent = 'Введите ответ и нажмите «Продолжить»';
        else status.textContent = 'Готов к работе';
        body.append(status);

        const actions = document.createElement('div');
        actions.className = 'qp-actions';
        const finalLabel = finalState === 'waiting' ? 'Переходим через 2 сек…' : finalState === 'error' ? 'Повторить финал' : 'Финал и дальше';
        actions.append(
            button('Назад', 'ghost', () => navigate(-1)),
            button(currentQuestionIndex === questions.length - 1 ? finalLabel : 'Следующий', 'primary', () => navigate(1), finalState === 'waiting' || finalTransitionClicked),
            renderBruteButton(question),
            button('Показать вопрос', 'ghost', () => showProblem(getProblem(question)))
        );
        body.append(actions);

        const list = document.createElement('div');
        list.className = 'qp-list';
        questions.forEach((item, index) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = index === currentQuestionIndex ? 'active' : '';
            row.innerHTML = `<span>${String(index + 1).padStart(2, '0')}</span><b></b><small>${item.bruteState.foundCorrect ? '✓' : formatTime(item.time)}</small>`;
            row.querySelector('b').textContent = item.question;
            row.addEventListener('click', () => goToQuestion(index));
            list.append(row);
        });
        body.append(list);

        const footer = document.createElement('div');
        footer.className = 'qp-footer';
        const typeLabel = document.createElement('span');
        typeLabel.innerHTML = `<span>Тип: ${currentTypeName}</span> · <span class="qp-live-state"></span> · <span class="qp-live-time"></span>`;
        footer.append(
            typeLabel,
            button(`Автоперебор: ${autoBruteEnabled ? 'ВКЛ' : 'ВЫКЛ'}`, autoBruteEnabled ? 'accent' : 'ghost', () => toggleAutoBrute(question))
        );
        body.append(footer);
        panel.append(body);
        ensureTelemetryTimer();
        updateTelemetry();
    }

    function createPanel() {
        document.getElementById(CONFIG.panelId)?.remove();
        const panel = document.createElement('section');
        panel.id = CONFIG.panelId;
        document.body.append(panel);
        updatePanel();
    }

    function createMediaPanel(typeLabel, statusLabel, restartHandler = null) {
        document.getElementById(CONFIG.panelId)?.remove();
        const panel = document.createElement('section');
        panel.id = CONFIG.panelId;
        panel.className = 'collapsed';

        const header = document.createElement('div');
        header.className = 'qp-header';
        header.innerHTML = `<div class="qp-brand"><div><b>QuizPilot</b><small></small></div></div><span class="qp-auto-state on">AUTO ВКЛ</span>`;
        header.querySelector('small').textContent = statusLabel;
        const controls = document.createElement('div');
        controls.className = 'qp-compact';
        if (restartHandler) controls.append(button('↻ RESTART', 'primary', restartHandler));
        controls.append(button('×', 'ghost square', () => { panel.style.display = 'none'; }));
        header.append(controls);

        const type = document.createElement('div');
        type.className = 'qp-mini-type';
        type.textContent = `Тип: ${typeLabel}`;
        panel.append(header, type);
        document.body.append(panel);
    }

    function injectStyles() {
        if (document.getElementById('quizpilot-styles')) return;
        const style = document.createElement('style');
        style.id = 'quizpilot-styles';
        style.textContent = `
            #${CONFIG.panelId}{--bg:#11131a;--card:#191c25;--line:#2a2e3b;--muted:#9298aa;--text:#f7f8fb;--purple:#8b5cf6;position:fixed;left:20px;bottom:20px;width:min(460px,calc(100vw - 40px));max-height:78vh;z-index:2147483646;color:var(--text);background:rgba(17,19,26,.97);border:1px solid var(--line);border-radius:18px;box-shadow:0 24px 70px rgba(0,0,0,.45);font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow:hidden;backdrop-filter:blur(16px)}
            #${CONFIG.panelId}.collapsed{width:auto;max-width:calc(100vw - 40px)}
            #${CONFIG.panelId} *{box-sizing:border-box}
            #${CONFIG.panelId} .qp-header{display:flex;align-items:center;gap:12px;padding:12px 14px;border-bottom:1px solid var(--line)}
            #${CONFIG.panelId}.collapsed .qp-header{border-bottom:0;padding:9px 10px}
            #${CONFIG.panelId} .qp-mini-type{display:none;padding:0 12px 8px;color:#aeb4c3;font-size:10px}#${CONFIG.panelId}.collapsed .qp-mini-type{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}#${CONFIG.panelId} .qp-mini-type span+span{padding-left:8px;border-left:1px solid var(--line)}
            #${CONFIG.panelId} .qp-brand{display:flex;align-items:center;gap:9px;min-width:0;margin-right:auto}.qp-brand b,.qp-brand small{display:block}.qp-brand small{color:var(--muted);font-size:10px;margin-top:1px}
            #${CONFIG.panelId} .qp-count{flex:0 0 auto;padding:4px 8px;border:1px solid var(--line);border-radius:99px;color:#cfd3df;background:#191c25;font-size:10px;font-weight:800;font-variant-numeric:tabular-nums}
            #${CONFIG.panelId} .qp-auto-state{flex:0 0 auto;color:#fca5a5;font-size:9px;font-weight:900;letter-spacing:.04em}.qp-auto-state.on{color:#86efac}
            #${CONFIG.panelId} .qp-compact{display:none;align-items:center;gap:5px}#${CONFIG.panelId}.collapsed .qp-compact{display:flex}#${CONFIG.panelId}.collapsed .qp-brand small{display:none}
            #${CONFIG.panelId} .qp-window-controls{display:flex;gap:5px}.qp-btn{appearance:none;border:0;border-radius:9px;padding:8px 11px;background:#252936;color:var(--text);font:inherit;font-weight:700;cursor:pointer;transition:.16s ease}.qp-btn:hover:not(:disabled){filter:brightness(1.16);transform:translateY(-1px)}.qp-btn:disabled{opacity:.5;cursor:default}.qp-btn.square{width:32px;padding:7px}.qp-btn.primary{background:#fff;color:#11131a}.qp-btn.accent{background:var(--purple)}.qp-btn.danger{background:#ef4444}.qp-btn.ghost{background:#252936;color:#dfe2ea}
            #${CONFIG.panelId} .qp-body{padding:16px;max-height:calc(78vh - 55px);overflow:auto}#${CONFIG.panelId}.collapsed .qp-body{display:none}.qp-meta{display:flex;gap:8px;color:#b9bfd0;font-size:11px;text-transform:uppercase;letter-spacing:.07em}.qp-meta span{padding:4px 7px;border:1px solid var(--line);border-radius:99px}.qp-title{font-size:17px;font-weight:800;line-height:1.28;margin:12px 0}.qp-progress{height:3px;background:#282c38;border-radius:99px;overflow:hidden}.qp-progress i{display:block;height:100%;background:linear-gradient(90deg,#8b5cf6,#38bdf8)}
            #${CONFIG.panelId} .qp-options{display:grid;gap:6px;margin:14px 0}.qp-options div{padding:8px 10px;border-radius:9px;background:var(--card);color:#c9cedb}.qp-options div.correct{color:#86efac;background:rgba(34,197,94,.12);outline:1px solid rgba(34,197,94,.3)}.qp-status{margin:10px 0 12px;color:var(--muted)}.qp-actions{display:flex;flex-wrap:wrap;gap:7px;padding-bottom:14px;border-bottom:1px solid var(--line)}
            #${CONFIG.panelId} .qp-list{display:grid;gap:3px;margin-top:12px;max-height:180px;overflow:auto}.qp-list button{display:grid;grid-template-columns:24px minmax(0,1fr) auto;gap:8px;align-items:center;width:100%;padding:7px 8px;border:0;border-radius:8px;background:transparent;color:var(--muted);text-align:left;cursor:pointer}.qp-list button:hover,.qp-list button.active{background:#202430;color:#fff}.qp-list span,.qp-list small{font-size:10px}.qp-list b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
            #${CONFIG.panelId} .qp-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);color:#c9cedb;font-size:11px}
            .video{position:relative!important}.video video,.video .video-player{position:relative!important;z-index:1!important}.in-video-problem-wrapper.qp-overlay-host{position:absolute!important;inset:0!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important;padding:16px!important;background:rgba(2,6,23,.82)!important;backdrop-filter:blur(5px)}.qp-overlay-question{position:relative!important;z-index:100000!important;width:min(760px,94%)!important;max-height:90%!important;overflow:auto!important;padding:20px!important;background:#fff!important;color:#111827!important;border-radius:16px!important;box-shadow:0 24px 70px rgba(0,0,0,.58)!important}
            .qp-active{outline:3px solid rgba(139,92,246,.7)!important}.qp-correct{outline:3px solid #22c55e!important}.qp-incorrect{outline:3px solid #ef4444!important}.qp-answer{background:rgba(34,197,94,.15)!important;border-left:4px solid #22c55e!important;padding-left:8px!important}.qp-result{margin-top:12px;padding:12px;border-radius:9px;font-weight:700;white-space:pre-line}.qp-result.success{color:#4ade80;background:rgba(34,197,94,.12)}.qp-result.failure{color:#f87171;background:rgba(239,68,68,.12)}
            @media(max-width:600px){#${CONFIG.panelId}{left:10px;bottom:10px;width:calc(100vw - 20px)}#${CONFIG.panelId}.collapsed{width:calc(100vw - 20px)}#${CONFIG.panelId}.collapsed .qp-brand{display:none}}
        `;
        document.head.append(style);
    }

    async function init() {
        if (isCourseHomePage()) {
            injectStyles();
            createMediaPanel('Домашняя страница', 'ожидание открытия материала');
            return;
        }
        const media = await detectPageMedia();
        if (media.type === 'rutube') {
            injectStyles();
            createMediaPanel('Rutube', 'запуск и переход через 3 секунды', async () => {
                finalTransitionClicked = false;
                const frame = findRutubeFrame();
                if (frame) await runRutubeAutopilot(frame);
            });
            await runRutubeAutopilot(media.element);
            return;
        }

        // Автозапуск не зависит от того, успела ли загрузиться конфигурация тестов.
        keepVideosMuted();
        startVideoAutomatically();
        try {
            await loadQuestions();
            if (!questions.length) {
                log.info('Вопросов нет — запускаем финальный переход');
                injectStyles();
                createMediaPanel('Без вопросов', 'сразу выполняется финал');
                await finishAndGoNext();
                return;
            }
            injectStyles();
            createPanel();
            log.ok(`QuizPilot 1.0 загружен, вопросов: ${questions.length}`);
            const firstQuestion = questions[currentQuestionIndex];
            const canBruteForce = firstQuestion.questionType === 'radio' || firstQuestion.questionType === 'checkbox';
            if (autoBruteEnabled && canBruteForce) {
                setTimeout(async () => {
                    await goToQuestion(0);
                    await sleep(500);
                    if (autoBruteEnabled) bruteForceQuestion(firstQuestion);
                }, 300);
            } else if (autoBruteEnabled) {
                log.info('Первый вопрос требует ручного ввода — автоперебор не запущен');
                setTimeout(() => goToQuestion(0), 300);
            }
        } catch (error) {
            console.error('[QuizPilot] Не удалось запустить userscript:', error);
        }
    }

    init();
})();
