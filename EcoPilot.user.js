// ==UserScript==
// @name         EcoPilot
// @namespace    https://open.etu.ru/courses/course-v1:kafedra-inzhenernoy-zashity-okruzhayushey-sredy+
// @version      1.0.0
// @description  Навигация по видеолекциям ECO без ответов на встроенные вопросы
// @author       EcoPilot
// @match        https://open.etu.ru/courses/course-v1:kafedra-inzhenernoy-zashity-okruzhayushey-sredy+ECO+fall_2026/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
    'use strict';

    const CONFIG = {
        panelId: 'ecopilot-panel',
        scanTimeoutMs: 20000,
        pollMs: 250,
        submitDelayMs: 900,
        nextDelayMs: 1200,
        scrollOffsetPx: 320,
    };

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    let activeRun = 0;
    let questionIndex = 0;
    let questions = [];
    let completionSent = false;
    let ratingSubmitted = false;
    let stageObserverInstalled = false;
    let pdfAutoAdvancing = false;

    const log = (...args) => console.log('%c[EcoPilot]', 'color:#10b981;font-weight:800', ...args);

    function visible(element) {
        return Boolean(element && element.offsetParent !== null);
    }

    async function waitFor(getValue, timeoutMs = CONFIG.scanTimeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const value = getValue();
            if (value) return value;
            await sleep(CONFIG.pollMs);
        }
        return null;
    }

    function getVisibleVideoBlock() {
        return [...document.querySelectorAll('.video')].find(visible) || document.querySelector('.video');
    }

    function getVisibleVideo() {
        return [...document.querySelectorAll('video')].find(visible) || document.querySelector('video');
    }

    function getVisiblePdfElement() {
        const candidates = [...document.querySelectorAll('iframe, embed, object')];
        return candidates.find(element => {
            if (!visible(element)) return false;
            const source = element.getAttribute('src') || element.getAttribute('data') || '';
            return /\.pdf(?:[?#]|$)/i.test(source) || element.getAttribute('type') === 'application/pdf';
        }) || null;
    }

    function getPdfSource(element) {
        return element?.getAttribute('src') || element?.getAttribute('data') || '';
    }

    async function countPdfPages(url) {
        try {
            const response = await fetch(url.split('#')[0], { credentials: 'include' });
            if (!response.ok) return 999;
            const text = new TextDecoder('latin1').decode(await response.arrayBuffer());
            return Math.max(1, (text.match(/\/Type\s*\/Page\b/g) || []).length) || 999;
        } catch (_) {
            return 999;
        }
    }

    async function scrollPdfToEnd() {
        if (pdfAutoAdvancing) return;
        pdfAutoAdvancing = true;
        const element = getVisiblePdfElement();
        if (!element) {
            pdfAutoAdvancing = false;
            return;
        }
        const source = getPdfSource(element);
        const pages = await countPdfPages(source);
        const target = `${source.split('#')[0]}#page=${pages}&view=FitH`;
        if (element.tagName === 'OBJECT') element.setAttribute('data', target);
        else element.setAttribute('src', target);
        element.dataset.ecopilotPdfEnd = '1';
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setStatus(`PDF: последняя страница (${pages === 999 ? 'авто' : pages})`);
        await sleep(1800);
        const next = getNativeNext();
        if (next) {
            next.click();
            setTimeout(restartForCurrentStage, 1200);
        } else {
            pdfAutoAdvancing = false;
            setStatus('PDF пролистан, кнопка «Дальше» не найдена');
        }
    }

    async function restartForCurrentStage() {
        activeRun += 1;
        questions = [];
        questionIndex = 0;
        completionSent = false;
        ratingSubmitted = false;
        pdfAutoAdvancing = false;
        document.getElementById(CONFIG.panelId)?.remove();
        await init();
    }

    function enterPdfMode() {
        const pdf = getVisiblePdfElement();
        if (!pdf) return false;
        document.querySelectorAll('.in-video-problem-wrapper.ecopilot-overlay').forEach(wrapper => {
            wrapper.style.setProperty('display', 'none', 'important');
        });
        const panel = document.getElementById(CONFIG.panelId);
        if (panel) {
            panel.querySelector('.eco-count').textContent = 'PDF';
            panel.querySelector('.eco-type').textContent = 'Режим: конспект PDF';
            panel.querySelector('[data-action="pause"]').style.display = 'none';
            panel.querySelector('[data-action="finish"]').style.display = 'none';
        }
        setStatus('PDF: переход к последней странице');
        if (pdf.dataset.ecopilotPdfEnd !== '1') scrollPdfToEnd();
        return true;
    }

    function installStageObserver() {
        if (stageObserverInstalled) return;
        stageObserverInstalled = true;
        let timer = 0;
        new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => enterPdfMode(), 350);
        }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'src', 'data'] });
    }

    async function startVideo() {
        const video = await waitFor(getVisibleVideo);
        if (!video) return null;
        video.muted = true;
        video.defaultMuted = true;
        video.playsInline = true;
        await video.play().catch(() => {});
        await sleep(300);
        window.scrollBy({ top: CONFIG.scrollOffsetPx, behavior: 'smooth' });
        return video;
    }

    function parseDuration(text) {
        const value = String(text || '').split('/').at(-1)?.trim();
        if (!value) return 0;
        return value.split(':').reduce((total, part) => total * 60 + Number(part || 0), 0);
    }

    function getDuration() {
        const playerText = document.querySelector('.vidtime')?.textContent;
        const parsed = parseDuration(playerText);
        if (parsed > 0) return parsed;
        const video = getVisibleVideo();
        return Number.isFinite(video?.duration) ? video.duration : 0;
    }

    function getCompletionMetadata() {
        const block = getVisibleVideoBlock();
        const raw = block?.dataset?.metadata;
        if (!raw) return null;
        try {
            return JSON.parse(raw.replace(/&quot;/g, '"'));
        } catch (error) {
            console.warn('[EcoPilot] Не удалось прочитать metadata', error);
            return null;
        }
    }

    function fillWatchTimes(duration) {
        if (!window.HXVideoWatch || !duration) return;
        const times = [];
        for (let tenth = 0; tenth < Math.floor(duration * 10); tenth += 5) {
            times.push(Number((tenth / 10 + Math.random() / 10).toFixed(6)));
        }
        window.HXVideoWatch.video_length = duration;
        window.HXVideoWatch.watch_times = times;
    }

    async function publishCompletion() {
        if (completionSent) return true;
        const metadata = getCompletionMetadata();
        const duration = getDuration();
        if (!metadata?.publishCompletionUrl || !duration) return false;

        fillWatchTimes(duration);
        const csrf = document.cookie.split('; ').find(row => row.startsWith('csrftoken='))?.split('=')[1] || '';
        const response = await fetch(metadata.publishCompletionUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Csrftoken': csrf },
            body: JSON.stringify({ completion: 1 }),
            credentials: 'include',
        });
        completionSent = response.ok;
        log(`Отметка просмотра: ${response.status}`);
        updatePanel();
        return response.ok;
    }

    function getRatingProblem() {
        const marker = [...document.querySelectorAll('input[type="hidden"][name="problem_id"]')]
            .find(input => input.value.trim() === 'Оценка просмотра видео');
        return marker?.closest('.xblock-student_view-problem, .problem, .xblock') || null;
    }

    async function submitViewingRating() {
        if (ratingSubmitted) return true;
        const problem = await waitFor(getRatingProblem, 8000);
        const submit = problem?.querySelector('.submit-attempt-container .submit');
        if (!submit || submit.disabled) return false;
        submit.click();
        ratingSubmitted = true;
        log('Отправлена только «Оценка просмотра видео»');
        updatePanel();
        return true;
    }

    function getNativeNext() {
        const labels = [...document.querySelectorAll('.sequence-nav-button-label')];
        const label = labels.find(item => /дальше|далее|next/i.test(item.textContent.trim())) || labels.at(-1);
        const control = label?.closest('button, a') || label;
        return control && !control.matches(':disabled, [aria-disabled="true"]') ? control : null;
    }

    async function finishLecture() {
        const completed = await publishCompletion();
        if (!completed) {
            setStatus('Не удалось отправить 100% просмотра');
            return;
        }
        await sleep(CONFIG.submitDelayMs);
        const submitted = await submitViewingRating();
        if (!submitted) {
            setStatus('Не найдена кнопка оценки просмотра');
            return;
        }
        await sleep(CONFIG.nextDelayMs);
        const next = getNativeNext();
        if (next) next.click();
    }

    function collectQuestions() {
        const wrappers = [...document.querySelectorAll('.in-video-problem-wrapper .xblock-student_view-problem')];
        document.querySelectorAll('.in-video-problem-wrapper').forEach(wrapper => {
            wrapper.classList.add('ecopilot-overlay');
            wrapper.style.setProperty('display', 'none', 'important');
        });
        questions = wrappers.filter(problem => {
            const id = problem.querySelector('input[name="problem_id"]')?.value || '';
            return id.trim() !== 'Оценка просмотра видео';
        });
    }

    function showQuestion(index) {
        if (!questions.length) return;
        questionIndex = Math.max(0, Math.min(index, questions.length - 1));
        questions.forEach((question, current) => {
            const active = current === questionIndex;
            question.closest('.in-video-problem-wrapper')?.style.setProperty('display', active ? 'flex' : 'none', 'important');
            question.style.display = active ? 'block' : 'none';
            question.classList.toggle('ecopilot-visible-question', active);
        });
        getVisibleVideo()?.pause();
        updatePanel();
    }

    function nextQuestion() {
        if (!questions.length) return finishLecture();
        if (questionIndex < questions.length - 1) showQuestion(questionIndex + 1);
        else finishLecture();
    }

    function previousQuestion() {
        if (questions.length) showQuestion(questionIndex - 1);
    }

    async function toggleVideoPause() {
        const video = getVisibleVideo();
        if (!video) return;
        if (video.paused) await video.play().catch(() => {});
        else video.pause();
        const button = document.querySelector(`#${CONFIG.panelId} [data-action="pause"]`);
        if (button) button.textContent = video.paused ? 'Пуск' : 'Пауза';
    }

    function shutdown() {
        activeRun += 1;
        document.getElementById(CONFIG.panelId)?.remove();
        document.querySelectorAll('.in-video-problem-wrapper.ecopilot-overlay').forEach(wrapper => {
            wrapper.classList.remove('ecopilot-overlay');
            wrapper.style.removeProperty('display');
        });
        questions.forEach(question => {
            question.style.removeProperty('display');
            question.classList.remove('ecopilot-visible-question');
        });
        document.getElementById('ecopilot-styles')?.remove();
        log('Интерфейс EcoPilot закрыт');
    }

    function setStatus(text) {
        const status = document.querySelector(`#${CONFIG.panelId} .eco-status`);
        if (status) status.textContent = text;
    }

    function updatePanel() {
        const panel = document.getElementById(CONFIG.panelId);
        if (!panel) return;
        const count = panel.querySelector('.eco-count');
        const status = panel.querySelector('.eco-status');
        if (count) count.textContent = questions.length ? `${questionIndex + 1} / ${questions.length}` : '0 вопросов';
        if (status) {
            status.textContent = completionSent
                ? (ratingSubmitted ? 'Просмотр и оценка отправлены' : '100% просмотра отправлено')
                : 'Ответы заблокированы';
        }
    }

    function createPanel() {
        document.getElementById(CONFIG.panelId)?.remove();
        const panel = document.createElement('section');
        panel.id = CONFIG.panelId;
        panel.innerHTML = `
            <div class="eco-head"><span class="eco-logo">E</span><div><b>EcoPilot</b><small class="eco-status">Ответы заблокированы</small></div><span class="eco-count"></span></div>
            <div class="eco-actions">
                <button type="button" data-action="prev">Назад</button>
                <button type="button" data-action="next" class="primary">Продолжить</button>
                <button type="button" data-action="pause">Пауза</button>
                <button type="button" data-action="finish">Завершить видео</button>
                <button type="button" data-action="close">Закрыть</button>
            </div>
            <div class="eco-type">Режим: ручной выбор · без автоответов</div>`;
        panel.querySelector('[data-action="prev"]').addEventListener('click', previousQuestion);
        panel.querySelector('[data-action="next"]').addEventListener('click', nextQuestion);
        panel.querySelector('[data-action="pause"]').addEventListener('click', toggleVideoPause);
        panel.querySelector('[data-action="finish"]').addEventListener('click', finishLecture);
        panel.querySelector('[data-action="close"]').addEventListener('click', shutdown);
        document.body.append(panel);
        updatePanel();
    }

    function injectStyles() {
        if (document.getElementById('ecopilot-styles')) return;
        const style = document.createElement('style');
        style.id = 'ecopilot-styles';
        style.textContent = `
            #${CONFIG.panelId}{position:fixed;left:20px;bottom:20px;z-index:2147483647;width:340px;max-width:calc(100vw - 40px);padding:12px;color:#f8fafc;background:rgba(15,23,42,.96);border:1px solid #334155;border-radius:16px;box-shadow:0 20px 55px rgba(0,0,0,.4);font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;backdrop-filter:blur(14px)}
            #${CONFIG.panelId} *{box-sizing:border-box}#${CONFIG.panelId} .eco-head{display:flex;align-items:center;gap:9px}.eco-logo{display:grid;place-items:center;width:30px;height:30px;border-radius:10px;background:linear-gradient(135deg,#10b981,#0f766e);font-weight:900}.eco-head div{flex:1}.eco-head b,.eco-head small{display:block}.eco-head small{margin-top:2px;color:#94a3b8;font-size:10px}.eco-count{padding:5px 8px;border-radius:99px;background:#1e293b;font-size:10px;font-weight:800}.eco-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:11px}.eco-actions button{border:0;border-radius:9px;padding:8px 10px;color:#e2e8f0;background:#263449;font:inherit;font-weight:750;cursor:pointer}.eco-actions button.primary{color:#052e2b;background:#6ee7b7}.eco-type{margin-top:9px;color:#94a3b8;font-size:10px;text-align:right}
            .video{position:relative!important}.video video,.video .video-player{position:relative;z-index:1!important}.in-video-problem-wrapper.ecopilot-overlay{position:absolute!important;inset:0!important;z-index:99999!important;display:flex!important;align-items:center!important;justify-content:center!important;background:rgba(2,6,23,.82)!important;backdrop-filter:blur(5px)}.in-video-problem-wrapper.ecopilot-overlay .xblock-student_view-problem{position:relative!important;z-index:100000!important;width:min(760px,92%)!important;max-height:88%!important;overflow:auto!important;padding:20px!important;background:#fff!important;border-radius:16px!important;box-shadow:0 24px 70px rgba(0,0,0,.55)!important}
        `;
        document.head.append(style);
    }

    async function init() {
        const run = ++activeRun;
        injectStyles();
        createPanel();
        installStageObserver();
        if (enterPdfMode()) return;
        await startVideo();
        if (run !== activeRun) return;
        collectQuestions();
        await publishCompletion();
        if (questions.length) showQuestion(0);
        else updatePanel();
        log(`Загружено вопросов: ${questions.length}. Отправка ответов отключена.`);
    }

    init();
})();
