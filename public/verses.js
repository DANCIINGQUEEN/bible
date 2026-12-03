// ===== 구절 읽기 페이지 (verses.html?book=X&chapter=Y) =====

const params = new URLSearchParams(location.search);
const bookIndex = parseInt(params.get('book'));
let currentChapter = parseInt(params.get('chapter'));

// 잘못된 파라미터면 홈으로
if (!bookIndex || bookIndex < 1 || bookIndex > 66 || !currentChapter || currentChapter < 1) {
    window.location.replace('/');
}

const headerTitle = document.getElementById('header-title');
const versesContent = document.getElementById('verses-content');
const chapterCarouselWrap = document.getElementById('chapter-carousel-wrap');
const chapterCarousel = document.getElementById('chapter-carousel');
const prevChapterBtn = document.getElementById('prev-chapter');
const nextChapterBtn = document.getElementById('next-chapter');
const prevLabel = document.getElementById('prev-label');
const nextLabel = document.getElementById('next-label');
const chapterIndicator = document.getElementById('chapter-indicator');
const shareFab = document.getElementById('share-fab');
const hlPopupEl = document.getElementById('hl-popup');

let bookName = '';
let totalChapters = 0;
let verses = [];
let selectedVerses = new Set(); // 공유용 임시 선택
const versesCache = {};

// ===== 형광펜 (localStorage 영구 저장) =====
const HIGHLIGHTS_KEY = 'bible-highlights';
const HL_COLORS = ['yellow', 'green', 'pink', 'blue', 'purple'];
let activeColor = 'blue'; // 마지막으로 사용한 색상
let hlPopupVerse = null;  // 팝업 대상 구절 번호

let press = null;
let suppressedClickItem = null;
let loadSequence = 0;

// --- localStorage CRUD ---

// 현재 장의 하이라이트 Map<verseNum, colorName> 반환 (O(1) 조회)
function getChapterHighlights() {
    try {
        const data = JSON.parse(localStorage.getItem(HIGHLIGHTS_KEY)) || {};
        const chapterData = data[`${bookIndex}-${currentChapter}`] || {};
        return new Map(Object.entries(chapterData).map(([k, v]) => [parseInt(k), v]));
    } catch {
        return new Map();
    }
}

function saveHighlight(verseNum, color) {
    try {
        const data = JSON.parse(localStorage.getItem(HIGHLIGHTS_KEY)) || {};
        const key = `${bookIndex}-${currentChapter}`;
        if (!data[key]) data[key] = {};
        data[key][verseNum] = color;
        localStorage.setItem(HIGHLIGHTS_KEY, JSON.stringify(data));
    } catch { /* 스토리지 오류 무시 */ }
}

function removeHighlight(verseNum) {
    try {
        const data = JSON.parse(localStorage.getItem(HIGHLIGHTS_KEY)) || {};
        const key = `${bookIndex}-${currentChapter}`;
        if (data[key]) {
            delete data[key][verseNum];
            if (Object.keys(data[key]).length === 0) delete data[key];
        }
        localStorage.setItem(HIGHLIGHTS_KEY, JSON.stringify(data));
    } catch { /* 스토리지 오류 무시 */ }
}

// DOM 아이템의 현재 하이라이트 색상 반환 (없으면 null)
function getItemHlColor(item) {
    return HL_COLORS.find(c => item.classList.contains(`hl-${c}`)) || null;
}

// 구절을 길게 눌러 색칠 모드에 들어가고, 닫을 때까지 유지한다.
function syncColorButtons() {
    hlPopupEl.querySelectorAll('[data-color]').forEach(btn => {
        const active = btn.dataset.color === activeColor;
        btn.classList.toggle('hl-btn-active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}
function showColorPicker(verseNum, keyboard = false) {
    selectedVerses.clear();
    hlPopupVerse = verseNum;
    syncColorButtons();
    hlPopupEl.inert = false;
    hlPopupEl.classList.add('active');
    updateSelection();
    if (keyboard) hlPopupEl.querySelector('.hl-btn-active')?.focus({ preventScroll: true });
}
function hideColorPicker(restoreFocus = false) {
    const target = restoreFocus && versesContent.querySelector('[data-verse="' + hlPopupVerse + '"]');
    hlPopupEl.classList.remove('active');
    hlPopupEl.inert = true;
    hlPopupVerse = null;
    updateSelection();
    if (target) target.focus({ preventScroll: true });
}
function paintVerse(n, color) {
    const item = versesContent.querySelector('[data-verse="' + n + '"]');
    if (!item) return;
    const oldColor = getItemHlColor(item);
    if (oldColor) item.classList.remove('hl-' + oldColor);
    if (color === 'erase') removeHighlight(n);
    else { item.classList.add('hl-' + color); saveHighlight(n, color); }
    updateSelection();
}
hlPopupEl.querySelectorAll('[data-color]').forEach(btn => {
    btn.addEventListener('click', () => {
        if (hlPopupVerse === null) return;
        activeColor = btn.dataset.color;
        syncColorButtons();
        paintVerse(hlPopupVerse, activeColor);
    });
});
document.getElementById('hl-close').addEventListener('click', () => hideColorPicker(true));

// ===== 뒤로가기 =====
document.getElementById('back-btn').addEventListener('click', () => {
    history.back();
});

// ===== 초기화 =====
async function init() {
    initSettingsPanel(versesContent);
    requestWakeLock(); // [PWA] 페이지 진입 시 초기 Wake Lock 요청

    try {
        const [books, chapters] = await Promise.all([
            fetchJSON('/api/books'),
            fetchJSON(`/api/books/${bookIndex}/chapters`),
        ]);

        const book = books.find(b => b.bookIndex === bookIndex);
        if (!book) { window.location.replace('/'); return; }

        bookName = book.bookName;
        totalChapters = chapters.length;

        if (currentChapter > totalChapters) currentChapter = totalChapters;

        await loadVerses(currentChapter, null);
    } catch (err) {
        versesContent.innerHTML = `<div class="loader">오류: ${err.message}</div>`;
    }
}

// ===== 구절 로드 =====
async function loadVerses(chapter, direction) {
    const sequence = ++loadSequence;
    cancelPress();
    suppressedClickItem = null;
    currentChapter = chapter;
    verses = [];
    versesContent.classList.remove("slide-out-left", "slide-out-right", "slide-in-left", "slide-in-right");

    // [Logic] 장 이동 즉시: 선택 상태·DOM 초기화 (이전 장 하이라이트 잔상 방지)
    selectedVerses.clear();
    versesContent.innerHTML = '';
    hideColorPicker();
    updateSelection();

    headerTitle.textContent = `${bookName} ${chapter}장`;
    document.title = `${bookName} ${chapter}장 | 개역개정 성경`;
    history.replaceState(null, '', `/verses.html?book=${bookIndex}&chapter=${chapter}`);

    // 캐러셀 즉시 업데이트 — 슬라이드 시작과 동기화
    if (direction && chapterCarousel.children.length === totalChapters) {
        updateCarouselActive();
    }

    // 슬라이드 애니메이션
    if (direction) {
        const slideOut = direction === 'next' ? 'slide-out-left' : 'slide-out-right';
        const slideIn = direction === 'next' ? 'slide-in-right' : 'slide-in-left';
        versesContent.classList.add(slideOut);
        await new Promise(r => setTimeout(r, 200));
        if (sequence !== loadSequence) return;
        versesContent.classList.remove(slideOut);
        versesContent.classList.add(slideIn);
        setTimeout(() => versesContent.classList.remove(slideIn), 300);
    }

    const cacheKey = `${bookIndex}-${chapter}`;

    if (versesCache[cacheKey]) {
        verses = versesCache[cacheKey];
        renderVerses();
    } else {
        versesContent.innerHTML = '<div class="loader">불러오는 중...</div>';
        try {
            const loaded = await fetchJSON(`/api/books/${bookIndex}/chapters/${chapter}`);
            versesCache[cacheKey] = loaded;
            if (sequence !== loadSequence) return;
            verses = loaded;
            renderVerses();
        } catch (err) {
            if (sequence !== loadSequence) return;
            versesContent.innerHTML = `<div class="loader">오류: ${err.message}</div>`;
        }
    }

    clearSelection();
    updateChapterNav();
    window.scrollTo({ top: 0 });

    prefetchChapter(chapter - 1);
    prefetchChapter(chapter + 1);
}

async function prefetchChapter(chapter) {
    if (chapter < 1 || chapter > totalChapters) return;
    const cacheKey = `${bookIndex}-${chapter}`;
    if (versesCache[cacheKey]) return;
    try {
        versesCache[cacheKey] = await fetchJSON(`/api/books/${bookIndex}/chapters/${chapter}`);
    } catch (e) { /* 프리페치 실패 무시 */ }
}

// ===== 구절 렌더링 =====
function renderVerses() {
    const hlMap = getChapterHighlights(); // 페이지당 1회 읽기, O(1) 조회
    let html = '';
    let lastHeadline = null;
    verses.forEach(v => {
        if (v.headline && v.headline !== lastHeadline) {
            html += `<div class="verse-headline">${v.headline}</div>`;
            lastHeadline = v.headline;
        }
        const hlColor = hlMap.get(v.verse);
        const hlClass = hlColor ? ` hl-${hlColor}` : '';
        html += `
            <div class="verse-item${hlClass}" data-verse="${v.verse}" role="button" tabindex="0" aria-pressed="false" aria-keyshortcuts="Shift+F10">
                <span class="verse-num">${v.verse}</span>
                <span class="verse-text">${v.content}</span>
            </div>
        `;
    });
    versesContent.innerHTML = html;

    versesContent.querySelectorAll('.verse-item').forEach(item => {
        const verseNum = parseInt(item.dataset.verse);

        item.addEventListener('click', e => {
            if (suppressedClickItem === item && e.detail !== 0) { suppressedClickItem = null; return; }
            activateVerse(verseNum);
        });
        item.addEventListener('pointerdown', e => {
            if (!e.isPrimary || e.button !== 0) { cancelPress(true); return; }
            cancelPress();
            suppressedClickItem = null;
            const pending = { id: e.pointerId, x: e.clientX, y: e.clientY, item };
            pending.timer = setTimeout(() => {
                if (press !== pending || !item.isConnected) return;
                press = null;
                suppressedClickItem = item;
                showColorPicker(verseNum);
            }, 500);
            press = pending;
        });
        item.addEventListener('contextmenu', e => {
            e.preventDefault();
            if (e.button === 2 && e.pointerType !== 'touch') { cancelPress(true); showColorPicker(verseNum); }
        });
        item.addEventListener('keydown', e => {
            if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                e.preventDefault();
                showColorPicker(verseNum, true);
            } else if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                if (!e.repeat) activateVerse(verseNum);
            }
        });
    });
}

// ===== 장 이동 =====
function goToChapter(direction) {
    const delta = direction === 'next' ? 1 : -1;
    const next = currentChapter + delta;
    if (next < 1 || next > totalChapters) return;
    loadVerses(next, direction);
}

document.getElementById('prev-chapter').addEventListener('click', () => goToChapter('prev'));
document.getElementById('next-chapter').addEventListener('click', () => goToChapter('next'));

// ===== 장 네비게이션 UI =====
function updateChapterNav() {
    prevChapterBtn.disabled = currentChapter <= 1;
    nextChapterBtn.disabled = currentChapter >= totalChapters;
    prevLabel.textContent = currentChapter > 1 ? `${currentChapter - 1}장` : '이전';
    nextLabel.textContent = currentChapter < totalChapters ? `${currentChapter + 1}장` : '다음';
    chapterIndicator.textContent = `${currentChapter} / ${totalChapters}`;

    if (chapterCarousel.children.length !== totalChapters) {
        renderChapterCarousel();
    } else {
        updateCarouselActive();
    }
}

// ===== 캐러셀 =====
function renderChapterCarousel() {
    chapterCarousel.innerHTML = '';
    for (let i = 1; i <= totalChapters; i++) {
        const btn = document.createElement('button');
        btn.className = 'chapter-carousel-btn' + (i === currentChapter ? ' active' : '');
        btn.textContent = i;
        btn.dataset.chapter = i;
        btn.addEventListener('click', () => {
            if (i === currentChapter) return;
            const dir = i > currentChapter ? 'next' : 'prev';
            loadVerses(i, dir);
        });
        chapterCarousel.appendChild(btn);
    }
    scrollCarouselToCenter(currentChapter, false);
}

function updateCarouselActive() {
    chapterCarousel.querySelectorAll('.chapter-carousel-btn').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.chapter) === currentChapter);
    });
    scrollCarouselToCenter(currentChapter);
}

function scrollCarouselToCenter(chapter, smooth = true) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
        const activeBtn = chapterCarousel.querySelector('.chapter-carousel-btn.active') ||
            chapterCarousel.children[chapter - 1];
        if (!activeBtn) return;
        chapterCarousel.scrollTo({
            left: activeBtn.offsetLeft - chapterCarousel.offsetWidth / 2 + activeBtn.offsetWidth / 2,
            behavior: smooth ? 'smooth' : 'instant',
        });
    }));
}

// ===== 스크롤 시 캐러셀 숨기기 =====
let lastScrollY = 0;
let carouselHidden = false;

window.addEventListener('scroll', () => {
    const delta = window.scrollY - lastScrollY;
    if (delta > 5 && !carouselHidden) {
        chapterCarouselWrap.classList.add('carousel-hidden');
        carouselHidden = true;
    } else if (delta < -5 && carouselHidden) {
        chapterCarouselWrap.classList.remove('carousel-hidden');
        carouselHidden = false;
    }
    lastScrollY = window.scrollY;
}, { passive: true });

// ===== 스와이프 제스처 =====
let touchStartX = 0;
let touchStartY = 0;
let touchOnCarousel = false;

document.getElementById('main').addEventListener('touchstart', (e) => {
    touchOnCarousel = e.target.closest('.chapter-carousel-wrap') !== null;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
}, { passive: true });

document.getElementById('main').addEventListener('touchend', (e) => {
    if (touchOnCarousel) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 50) {
        goToChapter(dx < 0 ? 'next' : 'prev');
    }
}, { passive: true });

// 공유 선택은 저장된 형광펜을 건드리지 않는다.
function activateVerse(n) {
    if (hlPopupVerse !== null) {
        hlPopupVerse = n;
        paintVerse(n, activeColor);
        return;
    }
    if (selectedVerses.has(n)) selectedVerses.delete(n);
    else selectedVerses.add(n);
    updateSelection();
}
function clearSelection() {
    selectedVerses.clear();
    updateSelection();
}
function updateSelection() {
    versesContent.querySelectorAll('.verse-item').forEach(item => {
        const n = Number(item.dataset.verse);
        const shareSelected = hlPopupVerse === null && selectedVerses.has(n);
        const markerTarget = hlPopupVerse === n;
        const selected = shareSelected || markerTarget;
        item.classList.toggle('share-selected', shareSelected);
        item.classList.toggle('selected', markerTarget && !getItemHlColor(item));
        item.setAttribute('aria-pressed', String(selected));
    });
    if (hlPopupVerse !== null) {
        shareFab.classList.remove('show', 'hide');
        shareFab.classList.add('hidden');
    } else if (selectedVerses.size) showFab();
    else hideFab();
}
document.addEventListener('click', e => {
    if (hlPopupVerse === null && !e.target.closest('.verse-item, .fab')) clearSelection();
});
document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (hlPopupVerse !== null) hideColorPicker(true);
    else clearSelection();
});

// ===== FAB =====
function showFab() {
    shareFab.classList.remove('hidden', 'hide');
    shareFab.classList.add('show');
}
function hideFab() {
    if (shareFab.classList.contains('show')) {
        shareFab.classList.remove('show');
        shareFab.classList.add('hide');
        shareFab.addEventListener('animationend', () => {
            if (shareFab.classList.contains('hide')) {
                shareFab.classList.add('hidden');
                shareFab.classList.remove('hide');
            }
        }, { once: true });
    }
}

// ===== 공유 =====
shareFab.addEventListener('click', async () => {
    const text = buildShareText();
    if (!text) return;
    if (navigator.share) {
        try { await navigator.share({ text }); }
        catch (err) { if (err.name !== 'AbortError') copyToClipboard(text); }
    } else {
        copyToClipboard(text);
    }
});

function buildShareText() {
    const sorted = [...selectedVerses].sort((a, b) => a - b);
    if (sorted.length === 0) return '';
    let range = '';
    if (sorted.length === 1) {
        range = `${sorted[0]}`;
    } else {
        const isConsecutive = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1);
        range = isConsecutive ? `${sorted[0]}-${sorted[sorted.length - 1]}` : sorted.join(', ');
    }
    const header = `${bookName} ${currentChapter}:${range}`;
    const body = sorted.map(num => {
        const v = verses.find(v => v.verse === num);
        return v ? v.content : '';
    }).join('\n');
    return `${header}\n${body}`;
}

function copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(() => {
        showToast('클립보드에 복사되었습니다');
    }).catch(() => {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('클립보드에 복사되었습니다');
    });
}

// 이동이나 스크롤을 길게 누르기로 처리하지 않는다.
function cancelPress(suppress = false) {
    if (!press) return;
    if (suppress) suppressedClickItem = press.item;
    clearTimeout(press.timer);
    press = null;
}
window.addEventListener('pointermove', e => {
    if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) cancelPress(true);
}, { passive: true });
window.addEventListener('pointerup', e => { if (press?.id === e.pointerId) cancelPress(); }, { passive: true });
window.addEventListener('pointercancel', e => { if (press?.id === e.pointerId) cancelPress(true); }, { passive: true });
window.addEventListener('scroll', () => cancelPress(true), { passive: true });
window.addEventListener('blur', () => cancelPress(true));

// ===== Wake Lock (PWA Guardian) =====
let wakeLockSentinel = null;

async function requestWakeLock() {
    if (!('wakeLock' in navigator) || !settings.wakeLock) return;
    try {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
    } catch { /* 권한 거부 또는 미지원 무시 */ }
}

function releaseWakeLock() {
    if (wakeLockSentinel) {
        wakeLockSentinel.release();
        wakeLockSentinel = null;
    }
}

// 백그라운드 → 포그라운드 복귀 시 Lock 재요청
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && settings.wakeLock) {
        requestWakeLock();
    }
});

// 설정 패널 토글 시 on/off 처리
window.addEventListener('settingsWakeLockChange', (e) => {
    e.detail ? requestWakeLock() : releaseWakeLock();
});

// ===== 실행 =====
init();
