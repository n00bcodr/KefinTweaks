// KefinTweaks Lite
// Watchlist (with Series Progress, Movie History and Statistics), one-click Remove from Continue Watching, Breadcrumbs and Subtitle Search, running on Jellyfin Enhanced's
// core (navigation, request cache, DOM observer, native tabs, toasts) instead of KefinTweaks' own.
// Based on KefinTweaks by ranaldsgift (MIT). Needs Jellyfin 12 and Jellyfin Enhanced 12.
//
// Load it as one JavaScript Injector script. Set window.KefinLiteDebug = true to see what it does.
(() => {
    'use strict';

    if (window.KefinLite) return;

    const FEATURES = {
        watchlist: true,
        removeContinue: true,
        breadcrumbs: true,
        subtitleSearch: true,
        ...window.KefinLiteConfig
    };

    // Jellyfin Enhanced's settings page looks for this to tell whether anything shows the watchlist.
    if (FEATURES.watchlist) window.KefinTweaksConfig ??= { lite: true, scripts: {} };

    const TYPES = [
        ['Movie', 'Movies', 'Movie'], ['Series', 'Shows', 'Show'], ['Season', 'Seasons', 'Season'], ['Episode', 'Episodes', 'Episode'],
        ['BoxSet', 'Collections', 'Box Set'], ['Playlist', 'Playlists', 'Playlist'], ['Video', 'Home Videos', 'Home Video']
    ];
    const SUPPORTED = new Set(TYPES.map(([type]) => type));

    const debug = (...args) => { if (window.KefinLiteDebug) console.debug('[KefinLite]', ...args); };
    const warn = (...args) => console.warn('[KefinLite]', ...args);

    let JE;
    let jf;
    const userId = () => ApiClient.getCurrentUserId();
    const plainId = id => String(id || '').replace(/-/g, '').toLowerCase();
    const isDetails = () => location.hash.startsWith('#/details');
    const detailsId = () => (isDetails() ? new URLSearchParams(location.hash.split('?')[1]).get('id') : null);
    const detailsHref = id => `#/details?id=${encodeURIComponent(id)}&serverId=${encodeURIComponent(ApiClient.serverId())}`;
    const escape = text => JE.core.ui.escapeHtml(text);
    const toast = (text, failed) => JE.core.ui.toast(escape(text), 3500, { failed: !!failed });

    function el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
            else node.setAttribute(key, value);
        }
        node.append(...children);
        return node;
    }
    const icon = (name, extra = '') => el('span', { class: `material-icons ${name} ${extra}`.trim(), 'aria-hidden': 'true' });

    // ── Watchlist state: one request per sign-in, then kept right by the server's own messages ─────────────────────
    const listed = new Map(); // plain id -> type ('' when a message named it without one)
    let listReady = null;
    let panel = null;
    let listVersion = 0; // goes up with each change: what was drawn from an older one is drawn again
    let playVersion = 0;

    function loadListed() {
        return listReady ??= (async () => {
            const owner = userId();
            const query = new URLSearchParams({
                userId: owner, Filters: 'Likes', Recursive: 'true', IncludeItemTypes: [...SUPPORTED].join(','),
                EnableImages: 'false', EnableUserData: 'false', EnableTotalRecordCount: 'false'
            });
            const answer = await jf(`/Items?${query}`, { skipCache: true });
            if (owner !== userId()) return;
            listed.clear();
            for (const item of answer.Items || []) listed.set(plainId(item.Id), item.Type);
            debug('watchlist loaded', listed.size);
            paintButtons();
        })().catch(error => {
            listReady = null;
            if (error?.name !== 'AbortError') warn('Could not load the watchlist', error);
        });
    }

    function setListed(id, on, type = '') {
        const key = plainId(id);
        if (listed.has(key) === on) return;
        if (on) listed.set(key, type);
        else listed.delete(key);
        listVersion++;
        paintButtons(key);
    }

    /** likes=false, not a cleared rating: Jellyfin Enhanced's Seerr sync reads false as "taken off the list". */
    async function saveListed(id, on, type) {
        setListed(id, on, type);
        try {
            await jf(`/UserItems/${id}/Rating?userId=${userId()}&likes=${on}`, { method: 'POST' });
        } catch (error) {
            if (error?.name === 'MutationUncertainError') {
                // The answer was lost, not refused: the server says which it is.
                listReady = null;
                await loadListed();
                return;
            }
            setListed(id, !on, type);
            warn('Could not save the watchlist change', error);
            toast('Could not update the watchlist', true);
        }
    }

    function paint(button) {
        const on = listed.has(plainId(button.dataset.id));
        button.dataset.active = String(on);
        button.title = on ? 'Remove from Watchlist' : 'Add to Watchlist';
        button.setAttribute('aria-pressed', String(on));
    }
    function paintButtons(key) {
        for (const button of document.querySelectorAll('.kl-watch')) {
            if (!key || plainId(button.dataset.id) === key) paint(button);
        }
    }

    function watchButton(id, type, className, content) {
        const button = el('button', { type: 'button', class: `kl-watch ${className}`, 'data-id': id, 'data-type': type, 'data-action': 'none' }, content);
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            void saveListed(button.dataset.id, button.dataset.active !== 'true', button.dataset.type);
        });
        paint(button);
        return button;
    }

    // ── Cards: buttons are made for the card under the pointer only, so there is nothing to observe ────────────────
    const CARD_BUTTON = 'cardOverlayButton cardOverlayButton-hover paper-icon-button-light';

    /** Sets the playback position to 0. Only that is sent, so watched state, play count and rating stay as they are. */
    async function resetProgress(card) {
        card.style.display = 'none';
        try {
            await jf(`/UserItems/${card.dataset.id}/UserData?userId=${userId()}`, { method: 'POST', body: { PlaybackPositionTicks: 0 } });
        } catch (error) {
            card.style.display = '';
            warn('Could not reset the position', error);
            toast('Could not remove from Continue Watching', true);
        }
    }

    function dressCard(card) {
        const overlay = card.querySelector('.cardOverlayContainer');
        const id = card.dataset.id;
        if (!overlay || !id) return;

        const row = overlay.querySelector('.cardOverlayButton-br');
        let watch = overlay.querySelector('.kl-watch');
        if (FEATURES.watchlist && row && SUPPORTED.has(card.dataset.type)) {
            if (!watch) {
                watch = watchButton(id, card.dataset.type, CARD_BUTTON, icon('bookmark', 'cardOverlayButtonIcon cardOverlayButtonIcon-hover'));
                row.prepend(watch);
            } else if (watch.dataset.id !== id) {
                // The page gave this card to another title.
                watch.dataset.id = id;
                watch.dataset.type = card.dataset.type;
                paint(watch);
            }
        } else watch?.remove();

        const canRemove = FEATURES.removeContinue && JE.detectCardRowSurface?.(card) === 'continuewatching';
        const remove = overlay.querySelector('.kl-remove');
        if (!canRemove) remove?.remove();
        else if (!remove) {
            const label = JE.t?.('remove_from_continue_watching') || 'Remove from Continue Watching';
            overlay.append(el('button', {
                type: 'button', class: `kl-remove ${CARD_BUTTON}`, title: label, 'aria-label': label, 'data-action': 'none',
                onclick: event => {
                    event.preventDefault();
                    event.stopPropagation();
                    void resetProgress(card);
                }
            }, icon('close')));
        }
    }

    function installCards() {
        let last = null;
        const over = event => {
            const card = event.target instanceof Element ? event.target.closest('.card[data-id]') : null;
            if (card === last) return;
            last = card;
            if (card) dressCard(card);
        };
        document.addEventListener('pointerover', over, { passive: true });
        document.addEventListener('focusin', over, { passive: true });
    }

    // ── Watchlist: details page, media bar, Home tab ───────────────────────────────────────────────────────────────
    async function dressDetails() {
        const id = detailsId();
        if (!id) return;
        const item = await JE.helpers.getItemCached(id);
        if (!item || detailsId() !== id) return;
        const page = document.querySelector('#itemDetailPage:not(.hide)');
        const buttons = page?.querySelector('.mainDetailButtons');
        if (!buttons) return;
        const old = buttons.querySelector('.kl-watch');
        if (!SUPPORTED.has(item.Type)) { old?.remove(); return; }
        if (old && plainId(old.dataset.id) === plainId(id)) return;
        old?.remove();
        const button = watchButton(id, item.Type, 'button-flat detailButton emby-button',
            el('div', { class: 'detailButton-content' }, icon('bookmark', 'detailButton-icon')));
        const trailer = buttons.querySelector('.btnPlayTrailer');
        if (trailer) trailer.after(button);
        else buttons.append(button);
    }

    function installMediaBar() {
        let watched = null;
        const dress = root => {
            for (const slide of root.querySelectorAll('.slide[data-item-id]')) {
                if (slide.querySelector('.kl-watch')) continue;
                const before = slide.querySelector('.button-container .favorite-button');
                const play = slide.querySelector('.button-container .play-button');
                if (!before && !play) continue;
                // KefinTweaks' name, which themes style. The bar's own classes each draw an icon of their own.
                const button = watchButton(slide.dataset.itemId, '', 'watchlist-button', icon('bookmark'));
                if (before) before.before(button);
                else play.after(button);
            }
        };
        const find = async () => {
            if (!/^(#\/home.*)?$/.test(location.hash)) return;
            const bar = await JE.core.dom.waitForElement('#slides-container', { timeout: 15000, quiet: true });
            if (!bar) return;
            dress(bar);
            if (bar === watched) return;
            watched = bar;
            JE.core.dom.createObserver('kefin-lite-media-bar', () => dress(bar), bar, { childList: true, subtree: true });
        };
        JE.core.navigation.onNavigate(find);
        void find();
    }

    function cardHtml(item, grid) {
        const wide = item.Type === 'Episode' || item.Type === 'Video';
        const tag = item.ImageTags?.Primary;
        const image = tag
            ? ApiClient.getScaledImageUrl(item.Id, { type: 'Primary', tag, maxWidth: wide ? 480 : 320, quality: 90 })
            : item.SeriesId && item.SeriesPrimaryImageTag
                ? ApiClient.getScaledImageUrl(item.SeriesId, { type: 'Primary', tag: item.SeriesPrimaryImageTag, maxWidth: 320, quality: 90 })
                : '';
        const id = escape(item.Id);
        const server = escape(item.ServerId);
        const type = escape(item.Type);
        const title = escape(item.SeriesName || item.Name);
        const number = item.Type === 'Episode' && item.IndexNumber != null ? `S${item.ParentIndexNumber ?? 0}:E${item.IndexNumber} - ` : '';
        const second = escape(item.SeriesName ? number + item.Name : item.ProductionYear || '');
        const shape = wide ? (grid ? 'backdrop' : 'overflowBackdrop') : grid ? 'portrait' : 'overflowPortrait';
        const { Played: seen, UnplayedItemCount: left, PlayedPercentage: percent, IsFavorite: favourite } = item.UserData || {};
        const mark = seen ? '<div class="playedIndicator indicator"><span class="material-icons indicatorIcon check" aria-hidden="true"></span></div>'
            : left ? `<div class="countIndicator indicator">${left}</div>` : '';
        const data = `data-id="${id}" data-serverid="${server}" data-type="${type}"`;
        const hover = `${CARD_BUTTON} itemAction`;
        return `<div class="card ${shape}Card card-hoverable card-withuserdata" data-action="link" data-isfolder="${!!item.IsFolder}"
                data-mediatype="${escape(item.MediaType || '')}" ${data}>
            <div class="cardBox cardBox-bottompadded">
                <div class="cardScalable">
                    <div class="cardPadder cardPadder-${shape}"></div>
                    <a href="${escape(detailsHref(item.Id))}" data-action="link" class="cardImageContainer coveredImage cardContent itemAction"
                        aria-label="${title}" ${image ? `style="background-image:url('${escape(image)}')"` : ''}>
                        ${image ? '' : `<div class="cardText cardDefaultText">${title}</div>`}
                        ${mark ? `<div class="cardIndicators">${mark}</div>` : ''}
                        ${percent > 0 && percent < 100 ? `<div class="innerCardFooter fullInnerCardFooter innerCardFooterClear"><div class="itemProgressBar">
                            <div class="itemProgressBarForeground" style="width:${percent}%"></div></div></div>` : ''}</a>
                    <div class="cardOverlayContainer itemAction" data-action="link">
                        <button is="paper-icon-button-light" type="button" class="${hover} cardOverlayFab-primary" data-action="resume" title="Play">
                            <span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover play_arrow" aria-hidden="true"></span></button>
                        <div class="cardOverlayButton-br flex">
                            <button is="emby-playstatebutton" type="button" data-action="none" class="${hover}" data-id="${id}" data-serverid="${server}"
                                data-itemtype="${type}" data-played="${!!item.UserData?.Played}">
                                <span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover check" aria-hidden="true"></span></button>
                            <button is="emby-ratingbutton" type="button" data-action="none" class="${hover}" data-id="${id}" data-serverid="${server}"
                                data-itemtype="${type}" data-likes="" data-isfavorite="${!!favourite}">
                                <span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover favorite" aria-hidden="true"></span></button>
                            <button is="paper-icon-button-light" type="button" class="${hover}" data-action="menu" title="More">
                                <span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover more_vert" aria-hidden="true"></span></button>
                        </div>
                    </div>
                </div>
                <div class="cardText cardTextCentered cardText-first"><bdi>${title}</bdi></div>
                <div class="cardText cardTextCentered cardText-secondary"><bdi>${second}</bdi></div>
            </div>
        </div>`;
    }

    // ── The Home tab: KefinTweaks' own markup and styles, drawn from a few shared requests ────────────────────────
    const VIEWS = [['watchlist', 'Watchlist'], ['progress', 'Series Progress'], ['history', 'Movie History'], ['statistics', 'Statistics']];
    const PAGE_SIZE = 20;
    const CHART_JS = 'https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js';
    const CHART_HASH = 'sha384-jb8JQMbMoBUzgWatfe6COACi2ljcDdZQ2OxczGA3bGNeWe+6DChMTBJemed7ZnvJ';

    let view = 'watchlist';
    const drawing = {}; // view -> how often it was drawn: only the newest answer may fill it
    let drawn = {};    // view -> the version of the data on screen
    let played = null; // { version, data }: shared by the three views about what was watched
    let paging = freshPaging();
    const own = new Map(); // ids just changed from here, so that the server's message about them reloads nothing

    function freshPaging() { return { progress: { page: 1, search: '' }, history: { page: 1, search: '' } }; }
    const markOwn = (...ids) => ids.forEach(id => own.set(plainId(id), Date.now() + 10000));
    const isOwn = id => own.get(plainId(id)) > Date.now();

    const $ = selector => panel?.querySelector(selector);
    const text = (selector, value) => { const node = $(selector); if (node) node.textContent = value; };
    const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
    const lastPlayed = item => Date.parse(item?.UserData?.LastPlayedDate || '') || 0;
    const imageUrl = (item, type, size, tag = item.ImageTags?.[type]) =>
        (tag ? escape(ApiClient.getScaledImageUrl(item.Id, { type, tag, quality: 90, ...size })) : '');
    const chunksOf = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));
    const itemsOf = async query => (await jf(`/Items?${new URLSearchParams({
        userId: userId(), Recursive: 'true', EnableTotalRecordCount: 'false', ...query
    })}`, { skipCache: true, timeoutMs: 60000 })).Items || [];
    const byNumber = (a, b) => (a.ParentIndexNumber ?? 0) - (b.ParentIndexNumber ?? 0) || (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0);
    const episodeNumber = episode => `${episode.ParentIndexNumber ?? '?'}x${String(episode.IndexNumber ?? '?').padStart(2, '0')}`;

    function timeAgo(time) {
        const seconds = Math.floor((Date.now() - time) / 1000);
        if (seconds < 60) return 'just now';
        for (const [size, word] of [[31536000, 'year'], [2592000, 'month'], [86400, 'day'], [3600, 'hour'], [60, 'minute']]) {
            if (seconds >= size) return `${plural(Math.floor(seconds / size), word)} ago`;
        }
    }
    const watchedDate = time => new Date(time).toLocaleDateString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
    });

    /** Works out what a show's card says. Complete means every episode, never 99.6% rounded up. */
    function count(show) {
        show.watchedCount = show.episodes.length;
        if (show.unwatched) show.totalEpisodes = show.watchedCount + show.unwatched.length;
        show.remainingCount = show.totalEpisodes - show.watchedCount;
        show.percentage = show.remainingCount ? Math.min(99, Math.round(100 * show.watchedCount / show.totalEpisodes)) : 100;
        show.last = show.episodes.reduce((newest, episode) => (lastPlayed(episode) > lastPlayed(newest) ? episode : newest), show.episodes[0]);
        return show;
    }

    /** Everything watched, in one request for each kind, and the episode counts of the shows in it. */
    function loadPlayed() {
        if (played?.version === playVersion) return played.data;
        const entry = played = { version: playVersion };
        entry.data = (async () => {
            const [episodes, films, specials] = await Promise.all([
                itemsOf({ IncludeItemTypes: 'Episode', Filters: 'IsPlayed', EnableImages: 'false' }),
                itemsOf({
                    IncludeItemTypes: 'Movie', Filters: 'IsPlayed', Fields: 'ProviderIds,Genres', EnableImageTypes: 'Primary,Backdrop,Thumb', ImageTypeLimit: '1'
                }),
                itemsOf({ IncludeItemTypes: 'Episode', ParentIndexNumber: '0', IsMissing: 'false', EnableImages: 'false', EnableUserData: 'false' })
            ]);
            const bySeries = new Map();
            for (const episode of episodes) {
                if (!episode.SeriesId || episode.ParentIndexNumber === 0) continue;
                if (!bySeries.has(episode.SeriesId)) bySeries.set(episode.SeriesId, []);
                bySeries.get(episode.SeriesId).push(episode);
            }
            const extra = new Map();
            for (const special of specials) extra.set(special.SeriesId, (extra.get(special.SeriesId) || 0) + 1);
            const series = (await Promise.all(chunksOf([...bySeries.keys()], 100).map(ids => itemsOf({
                Ids: ids.join(','), Fields: 'RecursiveItemCount', EnableImageTypes: 'Primary,Banner', ImageTypeLimit: '1'
            })))).flat();
            const shows = series.map(item => {
                const seen = bySeries.get(item.Id) || [];
                return count({
                    series: item, episodes: seen, totalEpisodes: Math.max(seen.length, (item.RecursiveItemCount || 0) - (extra.get(item.Id) || 0))
                });
            });
            // The same film in two libraries counts once.
            const known = new Set();
            const movies = films.sort((a, b) => lastPlayed(b) - lastPlayed(a)).filter(film => {
                const id = film.ProviderIds?.Imdb;
                if (id && known.has(id)) return false;
                known.add(id);
                return true;
            });
            return { movies, shows };
        })();
        entry.data.catch(() => { if (played === entry) played = null; });
        return entry.data;
    }

    /** The episodes a show still has to go, asked for when its card comes into view. With the watched ones, that is all of them. */
    function loadUnwatched(show) {
        if (!show.remainingCount && !show.unwatched) show.unwatched = [];
        if (show.unwatched) return Promise.resolve(show.unwatched);
        return show.loading ??= itemsOf({
            ParentId: show.series.Id, IncludeItemTypes: 'Episode', Filters: 'IsUnplayed', IsMissing: 'false',
            EnableImageTypes: 'Primary', ImageTypeLimit: '1'
        }).then(episodes => {
            show.unwatched = episodes.filter(episode => episode.ParentIndexNumber !== 0).sort(byNumber);
            count(show);
            return show.unwatched;
        }).finally(() => { show.loading = null; });
    }

    // ── Dialogs, built like Jellyfin's ─────────────────────────────────────────────────────────────────────────────
    const modals = [];
    function openModal({ id, title = '', content, footer }) {
        const back = document.activeElement;
        const backdrop = el('div', { class: 'dialogBackdrop dialogBackdropOpened' });
        const body = el('div', { class: 'kl-modal-body' });
        if (typeof content === 'string') body.innerHTML = content;
        else body.append(content);
        const close = () => {
            const index = modals.indexOf(modal);
            if (index < 0) return;
            modals.splice(index, 1);
            backdrop.remove();
            holder.remove();
            if (back?.isConnected) back.focus?.({ preventScroll: true });
        };
        const dialog = el('div', {
            id, role: 'dialog', 'aria-modal': 'true', 'aria-label': title || 'Options', tabindex: '-1',
            class: 'kl-modal focuscontainer dialog smoothScrollY ui-body-a background-theme-a formDialog centeredDialog opened'
        }, el('div', { class: 'formDialogHeader' }, ...(title ? [el('h2', { text: title })] : []),
            el('button', { type: 'button', class: 'btnCancel btnClose autoSize paper-icon-button-light', title: 'Close', onclick: close }, icon('close'))), body);
        if (footer) dialog.append(el('div', { class: 'formDialogFooter kl-modal-footer' }, ...footer));
        const holder = el('div', { class: 'dialogContainer', onclick: event => { if (event.target === holder) close(); } }, dialog);
        const modal = { dialog, body, close };
        modals.push(modal);
        document.body.append(backdrop, holder);
        dialog.focus({ preventScroll: true });
        return modal;
    }
    const closeModals = () => { for (const modal of [...modals]) modal.close(); };

    /** `buttons`: [class, icon, label, what to do]. The dialog closes when that has finished. */
    function askModal({ id, title, content, buttons }) {
        const modal = openModal({ id, title, content });
        modal.body.append(el('div', { class: 'confirmation-actions' }, ...buttons.map(([className, name, label, run]) => el('button', {
            type: 'button', class: className,
            onclick: async event => {
                event.currentTarget.disabled = true;
                try { await run?.(); } finally { modal.close(); }
            }
        }, icon(name), ` ${label}`))));
    }

    // ── Sorting ────────────────────────────────────────────────────────────────────────────────────────────────────
    const byText = (a, b) => a.localeCompare(b);
    const date = item => Date.parse(item.PremiereDate || '') || (item.ProductionYear ? Date.UTC(item.ProductionYear, 0) : 0);
    // Each compares ascending. The choice is kept where KefinTweaks kept it.
    const SORTS = {
        progress: {
            store: 'kefinTweaks_progressSort', button: '#progress-sort-btn',
            options: {
                lastWatched: ['Last Watched', (a, b) => lastPlayed(a.last) - lastPlayed(b.last)],
                name: ['Name', (a, b) => byText(a.series.SortName || a.series.Name, b.series.SortName || b.series.Name)],
                progress: ['Progress', (a, b) => a.watchedCount / a.totalEpisodes - b.watchedCount / b.totalEpisodes || lastPlayed(a.last) - lastPlayed(b.last)],
                episodeCount: ['Episode Count', (a, b) => a.totalEpisodes - b.totalEpisodes],
                releaseDate: ['Release Date', (a, b) => date(a.series) - date(b.series)]
            }
        },
        history: {
            store: 'kefinTweaks_movieSort', button: '#movie-sort-btn',
            options: {
                lastWatched: ['Last Watched', (a, b) => lastPlayed(a) - lastPlayed(b)],
                name: ['Name', (a, b) => byText(a.SortName || a.Name, b.SortName || b.Name)],
                premiereDate: ['Premiere Date', (a, b) => date(a) - date(b)],
                runtime: ['Runtime', (a, b) => (a.RunTimeTicks || 0) - (b.RunTimeTicks || 0)]
            }
        }
    };
    function sortOf(kind) {
        const { store, options } = SORTS[kind];
        const saved = localStorage.getItem(store);
        const key = options[saved] ? saved : 'lastWatched';
        const direction = localStorage.getItem(`${store}Direction`);
        return { key, direction: direction === 'asc' || direction === 'desc' ? direction : key === 'name' ? 'asc' : 'desc' };
    }
    function labelSort(kind) {
        const { key, direction } = sortOf(kind);
        text(`${SORTS[kind].button} .sort-label`, `${SORTS[kind].options[key][0]} ${direction === 'asc' ? '↑' : '↓'}`);
    }
    function sortModal(kind) {
        const { store, options } = SORTS[kind];
        const now = sortOf(kind);
        const radio = (name, value, label, on) => `<label class="radio-label-block mdl-radio mdl-js-radio mdl-js-ripple-effect show-focus">
            <input type="radio" name="${name}" value="${value}" class="mdl-radio__button" ${on ? 'checked' : ''}>
            <div class="mdl-radio__circles"><svg><circle class="mdl-radio__outer-circle" cx="50%" cy="50%" r="50%" fill="none" stroke="currentcolor"
                stroke-width="0.13em"></circle><circle class="mdl-radio__inner-circle" cx="50%" cy="50%" r="25%" fill="currentcolor"></circle></svg>
                <div class="mdl-radio__focus-circle"></div></div>
            <span class="radioButtonLabel mdl-radio__label">${label}</span></label>`;
        const { body } = openModal({
            id: 'sort-modal',
            content: `<h2>Sort By</h2><div>${Object.entries(options).map(([key, [label]]) => radio('kl-sort', key, label, key === now.key)).join('')}</div>
                <h2>Sort Order</h2><div>${radio('kl-order', 'asc', 'Ascending', now.direction === 'asc')}${radio('kl-order', 'desc', 'Descending', now.direction === 'desc')}</div>`
        });
        body.addEventListener('change', () => {
            localStorage.setItem(store, body.querySelector('[name="kl-sort"]:checked').value);
            localStorage.setItem(`${store}Direction`, body.querySelector('[name="kl-order"]:checked').value);
            paging[kind].page = 1;
            labelSort(kind);
            void drawList(kind);
        });
    }

    // ── The page itself ────────────────────────────────────────────────────────────────────────────────────────────
    function shellHtml() {
        const pill = (name, id, label = '') => `<div class="${name}"><span id="${id}">${label}</span></div>`;
        const refresh = '<button type="button" class="paper-icon-button-light emby-button" data-do="refresh" title="Refresh from the server"><span class="material-icons refresh" aria-hidden="true"></span></button>';
        const sort = id => `<button type="button" class="sort-button" id="${id}" data-do="sort"><span class="material-icons sort" aria-hidden="true"></span>
            <span class="sort-label"></span><span class="material-icons arrow_drop_down" aria-hidden="true"></span></button>`;
        const search = (id, label) => `<div class="search-container"><div class="search-input-wrapper">
            <span class="material-icons search-icon search" aria-hidden="true"></span>
            <input type="text" id="${id}" class="search-input" placeholder="${label}" aria-label="${label}" autocomplete="off">
            <button type="button" class="search-clear-btn" data-do="clear" title="Clear" style="display:none"><span class="material-icons close" aria-hidden="true"></span></button>
        </div></div>`;
        const empty = (name, symbol, title, subtitle) => `<div class="${name}" style="display:none"><div class="empty-message-icon"><span class="material-icons ${symbol}" aria-hidden="true"></span></div>
            <div class="empty-message-title">${title}</div><div class="empty-message-subtitle">${subtitle}</div></div>`;
        const stat = (symbol, id, label) => `<div class="stat-card"><div class="stat-icon"><span class="material-icons ${symbol}" aria-hidden="true"></span></div>
            <div class="stat-content"><div class="stat-value" id="${id}">0</div><div class="stat-label">${label}</div></div></div>`;
        return `<div class="watchlist-tabs">${VIEWS.map(([name, label]) => `<button type="button" data-tab="${name}">${label}</button>`).join('')}</div>
        <div data-tab="watchlist" data-layout="Default">
            <div class="watchlist-header tab-header"><h2>My Watchlist</h2><div class="watchlist-header-right">
                <div class="watchlist-header-stats-container"></div>
                <button type="button" class="layout-toggle-btn" data-do="layout" title="Toggle layout"><span class="material-icons view_module" aria-hidden="true"></span></button>
                <button type="button" class="layout-toggle-btn" data-do="transfer" title="Import/Export Watchlist"><span class="material-icons import_export" aria-hidden="true"></span></button>
                ${refresh}</div></div>
            <div class="watchlist-progressive-results"></div>
            ${empty('watchlist-empty-message', 'bookmark_border', 'Your Watchlist is Empty',
        'Click the <span class="material-icons bookmark_border" aria-hidden="true"></span> to add movies and shows to your watchlist')}
        </div>
        <div data-tab="progress">
            <div class="progress-tab-header tab-header"><h2>Series Progress</h2><div class="progress-header-stats-container">
                ${pill('progress-header-stats', 'completed-count', '0 Watched')}${pill('progress-header-stats', 'progress-count', '0 In Progress')}${sort('progress-sort-btn')}${refresh}</div></div>
            ${search('progress-search', 'Search shows...')}
            <div class="paginated-container"><div class="progress-series kl-list"></div></div>
            ${empty('progress-empty-message', 'tv', 'No Progress to Show', 'Start watching some shows to track your progress here')}
        </div>
        <div data-tab="history">
            <div class="movie-history-header tab-header"><h2>Movie Watched History</h2><div class="movie-history-stats-container">
                ${pill('movie-history-stats', 'movie-count', '0 Watched')}${sort('movie-sort-btn')}${refresh}</div></div>
            ${search('movie-search', 'Search movies...')}
            <div class="paginated-container"><div class="movie-history-grid kl-list"></div></div>
            ${empty('movie-history-empty-message', 'movie', 'No Movies Watched', 'Start watching some movies to see your history here')}
        </div>
        <div data-tab="statistics" data-ready="false">
            <div class="loading-container">${LOADING}</div>
            <div class="progress-stats-container">
                <div class="progress-stats-grid">${stat('movie', 'stat-movies-watched', 'Movies Watched')}${stat('check_circle_outline', 'stat-series-watched', 'Series Watched')}
                    ${stat('tv', 'stat-episodes-watched', 'Episodes Watched')}${stat('play_circle', 'stat-series-started', 'Series Started')}${stat('schedule', 'stat-hours-watched', 'Hours Watched')}</div>
                <div class="top-shows-container"><div class="top-shows-header"><span class="material-icons star" aria-hidden="true"></span><span>Top 5 Shows</span>
                    <button type="button" class="show-all-btn" id="show-all-shows-btn" data-do="shows" title="View all watched shows"><span class="material-icons list" aria-hidden="true"></span><span>Show All</span></button></div>
                    <div class="top-shows-list" id="top-shows-list"></div></div>
            </div>
        </div>`;
    }
    const LOADING = '<div class="loading-message"><div class="loading-spinner"></div><div>Loading...</div></div>';

    function buildShell() {
        panel.innerHTML = shellHtml();
        labelSort('progress');
        labelSort('history');
        panel.addEventListener('click', onPanelClick);
        panel.addEventListener('input', event => {
            const kind = event.target.id === 'progress-search' ? 'progress' : event.target.id === 'movie-search' ? 'history' : null;
            if (!kind) return;
            paging[kind] = { page: 1, search: event.target.value };
            void drawList(kind);
        });
        // Jellyfin's page shortcuts must not see what is typed here.
        panel.addEventListener('keydown', event => { if (event.target.matches('.search-input')) event.stopPropagation(); });
    }

    const ACTIONS = {
        sort: () => sortModal(view),
        transfer: () => transferModal(),
        shows: () => showsModal(),
        clear: button => {
            const input = button.parentElement.querySelector('input');
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        },
        layout: button => {
            const tab = button.closest('[data-layout]');
            const list = tab.dataset.layout !== 'List';
            tab.dataset.layout = list ? 'List' : 'Default';
            button.querySelector('.material-icons').className = `material-icons ${list ? 'view_list' : 'view_module'}`;
        },
        refresh: async button => {
            const symbol = button.querySelector('.material-icons');
            button.disabled = true;
            if (view === 'watchlist') listVersion++;
            else playVersion++;
            const done = await drawPanel();
            symbol.className = `material-icons ${done ? 'check' : 'error'}`;
            setTimeout(() => { symbol.className = 'material-icons refresh'; button.disabled = false; }, 2000);
        },
        grid: button => {
            const type = button.closest('[data-kind]').dataset.kind;
            if (!gridTypes.delete(type)) gridTypes.add(type);
            fillWatchlist();
        },
        page: button => {
            paging[view].page = Number(button.dataset.page);
            void drawList(view);
            panel.scrollIntoView({ block: 'start' });
        },
        unwatched: button => toggleUnwatched(button),
        'mark-all': (button, show) => askMarkAll(show),
        episode: (button, show) => askEpisode(show, button.dataset.episodeId),
        favourite: button => toggleFavourite(button)
    };

    async function onPanelClick(event) {
        const tab = event.target.closest('.watchlist-tabs button');
        if (tab) {
            view = tab.dataset.tab;
            void drawPanel();
            return;
        }
        const button = event.target.closest('[data-do]');
        if (!button || button.classList.contains('disabled')) return;
        event.preventDefault();
        event.stopPropagation();
        const card = button.closest('.progress-card');
        try {
            await ACTIONS[button.dataset.do](button, card && (await loadPlayed()).shows.find(show => show.series.Id === card.dataset.seriesId));
        } catch (error) {
            if (error?.name !== 'AbortError') warn('Could not do that', button.dataset.do, error);
        }
    }

    // ── Watchlist ──────────────────────────────────────────────────────────────────────────────────────────────────
    const gridTypes = new Set();
    let listItems = [];

    async function drawWatchlist() {
        const host = $('.watchlist-progressive-results');
        if (!host.children.length) host.replaceChildren(JE.core.ui.skeletonGrid?.(12) || '');
        const items = await itemsOf({
            Filters: 'Likes', IncludeItemTypes: [...SUPPORTED].join(','), SortBy: 'PremiereDate,SortName', SortOrder: 'Descending',
            ImageTypeLimit: '1', EnableImageTypes: 'Primary'
        });
        return () => { listItems = items; fillWatchlist(); };
    }

    function fillWatchlist() {
        const groups = TYPES.map(([type, label, one]) => [type, label, one, listItems.filter(item => item.Type === type)]).filter(group => group[3].length);
        const order = ['Series', 'Season', 'Episode', 'Movie', 'BoxSet', 'Playlist', 'Video'];
        $('.watchlist-header-stats-container').innerHTML = [...groups].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
            .map(([, , one, items]) => `<div class="watchlist-header-stats"><span>${plural(items.length, one)}</span></div>`).join('');
        $('.watchlist-empty-message').style.display = groups.length ? 'none' : 'block';
        $('.watchlist-progressive-results').innerHTML = groups.map(([type, label, , items]) => {
            const grid = gridTypes.has(type);
            const cards = items.map(item => cardHtml(item, grid)).join('');
            return `<div class="verticalSection emby-scroller-container" data-kind="${type}">
                <div class="sectionTitleContainer sectionTitleContainer-cards padded-left"><h2 class="sectionTitle sectionTitle-cards">${label}</h2>
                    <button type="button" class="paper-icon-button-light kl-grid" data-do="grid" title="${grid ? 'Row layout' : 'Grid layout'}">
                        <span class="material-icons ${grid ? 'view_carousel' : 'grid_view'}" aria-hidden="true"></span></button></div>
                ${grid ? `<div is="emby-itemscontainer" class="itemsContainer padded-left padded-right vertical-wrap">${cards}</div>`
                : `<div is="emby-scroller" class="padded-top-focusscale padded-bottom-focusscale emby-scroller" data-horizontal="true" data-centerfocus="true">
                    <div is="emby-itemscontainer" class="focuscontainer-x itemsContainer scrollSlider animatedScrollX">${cards}</div></div>`}</div>`;
        }).join('');
    }

    // ── Series Progress and Movie History ──────────────────────────────────────────────────────────────────────────
    const LISTS = {
        progress: {
            tab: '[data-tab="progress"]:not(button)', empty: '.progress-empty-message', items: data => data.shows, make: showCard,
            finds: (show, words) => show.series.Name.toLowerCase().includes(words), none: 'No shows match your search'
        },
        history: {
            tab: '[data-tab="history"]:not(button)', empty: '.movie-history-empty-message', items: data => data.movies, make: movieCard,
            finds: (film, words) => `${film.Name} ${film.ProductionYear || ''} ${(film.Genres || []).join(' ')}`.toLowerCase().includes(words),
            none: 'No movies match your search'
        }
    };

    const cardSeen = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            cardSeen.unobserve(entry.target);
            void fillBar(entry.target);
        }
    }, { rootMargin: '200px' });

    function pagesHtml(page, pages) {
        const button = (to, body, off, active) => `<button type="button" class="pagination-btn${off ? ' disabled' : ''}${active ? ' active' : ''}" data-do="page" data-page="${to}">${body}</button>`;
        const arrow = (to, name, off) => button(to, `<span class="material-icons ${name}" aria-hidden="true"></span>`, off);
        let first = Math.max(1, page - 2);
        const final = Math.min(pages, first + 4);
        first = Math.max(1, final - 4);
        const dots = '<span class="pagination-ellipsis">...</span>';
        let numbers = first > 1 ? button(1, 1) + (first > 2 ? dots : '') : '';
        for (let each = first; each <= final; each++) numbers += button(each, each, false, each === page);
        if (final < pages) numbers += (final < pages - 1 ? dots : '') + button(pages, pages);
        return `<div class="pagination-info">Page ${page} of ${pages}</div><div class="pagination-controls">${arrow(1, 'first_page', page === 1)}${arrow(page - 1, 'chevron_left', page === 1)}
            <div class="pagination-pages">${numbers}</div>${arrow(page + 1, 'chevron_right', page === pages)}${arrow(pages, 'last_page', page === pages)}</div>`;
    }

    async function drawList(kind) {
        const data = await loadPlayed();
        if (!panel?.isConnected) return;
        const list = LISTS[kind];
        const tab = $(list.tab);
        const all = list.items(data);
        const words = paging[kind].search.trim().toLowerCase();
        const { key, direction } = sortOf(kind);
        const compare = SORTS[kind].options[key][1];
        const found = all.filter(item => list.finds(item, words)).sort((a, b) => (direction === 'asc' ? compare(a, b) : compare(b, a)));
        const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
        const page = paging[kind].page = Math.min(paging[kind].page, pages);

        showCounts(data);
        tab.querySelector('.search-clear-btn').style.display = words ? 'flex' : 'none';
        tab.querySelector(list.empty).style.display = all.length ? 'none' : 'block';
        for (const old of tab.querySelectorAll('.pagination')) old.remove();
        const host = tab.querySelector('.kl-list');
        cardSeen.disconnect();
        host.replaceChildren(...found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(list.make));
        if (all.length && !found.length) host.innerHTML = `<div class="loading-message">${list.none}</div>`;
        if (pages > 1) {
            host.before(el('div', { class: 'pagination pagination-top' }));
            host.after(el('div', { class: 'pagination pagination-bottom' }));
            for (const bar of tab.querySelectorAll('.pagination')) bar.innerHTML = pagesHtml(page, pages);
        }
        if (kind === 'progress') for (const card of host.querySelectorAll('.progress-card')) cardSeen.observe(card);
    }

    function showCounts({ shows, movies }) {
        const done = shows.filter(show => !show.remainingCount).length;
        text('#completed-count', `${done} Watched`);
        text('#progress-count', `${shows.length - done} In Progress`);
        text('#movie-count', `${movies.length} Watched`);
    }

    const cardShows = new WeakMap();
    function showCard(show) {
        const card = el('div', { class: 'progress-card', 'data-series-id': show.series.Id });
        cardShows.set(card, show);
        fillShowCard(card, show);
        return card;
    }

    function fillShowCard(card, show) {
        const { series, watchedCount, totalEpisodes, remainingCount, percentage, last } = show;
        const complete = !remainingCount;
        const href = escape(detailsHref(series.Id));
        const image = innerWidth > 768 ? imageUrl(series, 'Primary', { maxHeight: 400, maxWidth: 280 }) : imageUrl(series, 'Banner', { maxWidth: 600 });
        card.classList.toggle('progress-card-completed', complete);
        card.innerHTML = `<div class="progress-card-content">
            <div class="progress-poster"><a href="${href}" class="poster-link">${image ? `<img src="${image}" alt="${escape(series.Name)}" loading="lazy">` : ''}</a></div>
            <div class="progress-details">
                <div class="progress-header"><h3 class="progress-title"><a href="${href}" class="title-link">${escape(series.Name)}</a>
                    ${complete ? '<span class="completion-badge">✓ Complete</span>' : ''}</h3><div class="progress-percentage">${percentage}%</div></div>
                <div class="progress-bar-container"><div class="progress-bar ${complete ? 'progress-bar-completed' : ''}"></div></div>
                <div class="progress-stats"><span>Watched <strong>${watchedCount} of ${totalEpisodes}</strong> episodes${complete ? ' - <strong>Series Complete!</strong>'
            : ` which leaves <strong>${plural(remainingCount, 'episode')}</strong> left to watch.`}</span></div>
                ${lastPlayed(last) ? `<div class="progress-last-watched">Last watched <strong>${escape(`${episodeNumber(last)} "${last.Name}"`)}</strong> ${timeAgo(lastPlayed(last))} on ${watchedDate(lastPlayed(last))}.</div>` : ''}
                <div class="progress-actions">${complete ? '' : `<button type="button" class="action-link unwatched-toggle" data-do="unwatched">+ View Unwatched Episodes</button>
                    <button type="button" class="action-link mark-all-watched" data-do="mark-all">+ Mark All As Watched</button>`}</div>
                <div class="unwatched-episodes-container" style="display:none"><div class="unwatched-episodes-list"></div></div>
            </div></div>`;
        drawBar(card, show);
    }

    /** One block for each episode. Until the unwatched ones are known the watched blocks stand first, and none can be pressed. */
    function drawBar(card, show) {
        const bar = card.querySelector('.progress-bar');
        const block = (watched, props = {}) => el('div', { class: `progress-chunk ${watched ? 'watched' : 'unwatched'}`, ...props });
        if (show.remainingCount && !show.unwatched) {
            bar.replaceChildren(...Array.from({ length: show.totalEpisodes }, (_, index) => block(index < show.watchedCount)));
            return;
        }
        const waiting = new Set(show.unwatched);
        bar.replaceChildren(...[...show.episodes, ...waiting].sort(byNumber).map(episode => block(!waiting.has(episode), {
            'data-do': 'episode', 'data-episode-id': episode.Id,
            title: `S${episode.ParentIndexNumber ?? '?'}:E${episode.IndexNumber ?? '?'} - ${episode.Name} (${waiting.has(episode) ? 'Unwatched' : 'Watched'})`
        })));
    }

    async function fillBar(card) {
        const show = cardShows.get(card);
        if (!show || show.unwatched || !show.remainingCount) return;
        const before = show.totalEpisodes;
        try {
            await loadUnwatched(show);
        } catch (error) {
            if (error?.name !== 'AbortError') warn('Could not load the episodes', error);
            return;
        }
        if (!card.isConnected) return;
        if (show.totalEpisodes === before) drawBar(card, show);
        else redrawShow(card, show);
    }

    function redrawShow(card, show) {
        const open = card.querySelector('.unwatched-episodes-container').style.display !== 'none';
        fillShowCard(card, show);
        void loadPlayed().then(showCounts);
        if (open && show.remainingCount) void toggleUnwatched(card.querySelector('.unwatched-toggle'));
    }

    async function toggleUnwatched(button) {
        const card = button.closest('.progress-card');
        const show = cardShows.get(card);
        const holder = card.querySelector('.unwatched-episodes-container');
        const list = holder.firstElementChild;
        const opening = holder.style.display === 'none';
        holder.style.display = opening ? 'block' : 'none';
        button.textContent = opening ? '- Hide Unwatched Episodes' : '+ View Unwatched Episodes';
        if (!opening) return;
        if (!show.unwatched) list.innerHTML = '<div class="unwatched-loading">Loading unwatched episodes...</div>';
        try {
            const episodes = await loadUnwatched(show);
            list.innerHTML = episodes.map(episode => {
                const image = imageUrl(episode, 'Primary', { maxHeight: 120, maxWidth: 200 });
                return `<div class="unwatched-episode-item">
                    <button type="button" class="episode-watched-toggle" data-do="episode" data-episode-id="${escape(episode.Id)}" title="Mark as watched"><span class="material-icons check" aria-hidden="true"></span></button>
                    <div class="episode-image">${image ? `<img src="${image}" alt="" loading="lazy">` : '<div class="episode-placeholder"><span class="material-icons tv" aria-hidden="true"></span></div>'}</div>
                    <div class="episode-details"><div class="episode-title"><a href="${escape(detailsHref(episode.Id))}" class="episode-link">${escape(`${episodeNumber(episode)} - ${episode.Name || 'Untitled Episode'}`)}</a></div>
                        ${episode.PremiereDate ? `<div class="episode-date">${new Date(episode.PremiereDate).toLocaleDateString()}</div>` : ''}</div></div>`;
            }).join('') || '<div class="unwatched-empty">No unwatched episodes found</div>';
        } catch (error) {
            if (error?.name !== 'AbortError') warn('Could not load the episodes', error);
            list.innerHTML = '<div class="unwatched-error">Error loading episodes</div>';
        }
    }

    /** Saves it, then moves the episode between the two lists already here, so nothing is loaded again. */
    async function savePlayed(show, episode, on) {
        markOwn(episode.Id, episode.SeasonId, show.series.Id);
        const saved = await jf(`/UserPlayedItems/${episode.Id}?userId=${userId()}`, { method: on ? 'POST' : 'DELETE' });
        episode.UserData = { ...episode.UserData, ...saved, Played: on };
        if (on && !lastPlayed(episode)) episode.UserData.LastPlayedDate = new Date().toISOString();
        const [from, to] = on ? ['unwatched', 'episodes'] : ['episodes', 'unwatched'];
        show[from] = show[from].filter(each => each !== episode);
        show[to] = [...show[to], episode].sort(byNumber);
    }

    /** After a change made here: this card and the numbers follow, and the other views are drawn again when opened. */
    async function afterPlayed(show) {
        const data = await loadPlayed();
        if (show.episodes.length) count(show);
        else data.shows.splice(data.shows.indexOf(show), 1);
        const kept = drawn.progress;
        drawn = { watchlist: drawn.watchlist, progress: kept, history: drawn.history };
        const card = [...panel.querySelectorAll('.progress-card')].find(each => cardShows.get(each) === show);
        if (card && show.episodes.length) redrawShow(card, show);
        else void drawList('progress');
    }

    async function askEpisode(show, id) {
        await loadUnwatched(show);
        const watched = show.episodes.some(episode => episode.Id === id);
        const episode = [...show.episodes, ...show.unwatched].find(each => each.Id === id);
        if (!episode) return;
        askModal({
            id: 'episode-confirmation-modal', title: watched ? 'Remove Episode from Watched' : 'Mark Episode as Watched',
            content: `<div class="confirmation-body"><div class="episode-info"><div class="episode-title">${escape(episode.Name)}</div>
                <div class="episode-details">Season ${episode.ParentIndexNumber ?? '?'}, Episode ${episode.IndexNumber ?? '?'}</div></div>
                <div class="confirmation-message">${watched ? 'Are you sure you want to remove this episode from watched?' : 'Are you sure you want to mark this episode as watched?'}</div></div>`,
            buttons: [
                ['view-episode-btn', 'info', 'Go To Episode', () => { location.hash = detailsHref(id); }],
                ['confirm-btn', watched ? 'remove_circle' : 'check', watched ? 'Remove from Watched' : 'Mark as Watched', async () => {
                    try {
                        await savePlayed(show, episode, !watched);
                        await afterPlayed(show);
                    } catch (error) {
                        warn('Could not change the watched state', error);
                        toast('Could not change the watched state', true);
                    }
                }],
                ['cancel-btn', 'close', 'Cancel']
            ]
        });
    }

    async function askMarkAll(show) {
        const waiting = await loadUnwatched(show);
        askModal({
            id: 'mark-all-confirmation-modal', title: 'Mark All Episodes as Watched',
            content: `<div class="confirmation-body"><div class="series-info"><div class="series-title">${escape(show.series.Name)}</div>
                <div class="series-details">${show.watchedCount} of ${show.totalEpisodes} episodes watched (${show.percentage}%)</div></div>
                <div class="episode-count-info"><span class="episode-count">${waiting.length}</span> unwatched episodes will be marked as watched</div>
                <div class="confirmation-message">Are you sure you want to mark all remaining episodes as watched?</div></div>`,
            buttons: [
                ['confirm-btn', 'check_circle', 'Mark All as Watched', async () => {
                    let failed = 0;
                    for (const some of chunksOf(waiting, 5)) {
                        const results = await Promise.allSettled(some.map(episode => savePlayed(show, episode, true)));
                        failed += results.filter(result => result.status === 'rejected').length;
                    }
                    if (failed) toast(`Could not mark ${plural(failed, 'episode')} as watched`, true);
                    await afterPlayed(show);
                }],
                ['cancel-btn', 'close', 'Cancel']
            ]
        });
    }

    function movieCard(film) {
        const href = escape(detailsHref(film.Id));
        const image = imageUrl(film, 'Thumb', { maxWidth: 560 }) || imageUrl(film, 'Backdrop', { maxWidth: 560 }, film.BackdropImageTags?.[0])
            || imageUrl(film, 'Primary', { maxWidth: 560 });
        const favourite = !!film.UserData?.IsFavorite;
        const card = el('div', { class: 'movie-card' });
        card.innerHTML = `<a href="${href}"><div class="movie-poster">
                ${image ? `<img src="${image}" alt="${escape(film.Name)}" loading="lazy">` : '<div class="movie-poster-placeholder"><span class="material-icons movie" aria-hidden="true"></span></div>'}
                <div class="movie-poster-overlay"><div class="movie-watched-badge"><span class="material-icons check_circle" aria-hidden="true"></span><span>Watched</span></div>
                    <button type="button" class="cardOverlayButton cardOverlayButton-hover emby-button ${favourite ? 'favorited' : ''}" data-do="favourite" data-id="${escape(film.Id)}" title="Favourite" aria-pressed="${favourite}">
                        <span class="material-icons ${favourite ? 'favorite' : 'favorite_border'}" aria-hidden="true"></span></button></div></div></a>
            <div class="movie-details"><a href="${href}"><h3 class="movie-title">${escape(film.Name)}</h3></a>
                <div class="movie-meta"><div class="movie-year">${film.ProductionYear || (film.PremiereDate ? new Date(film.PremiereDate).getFullYear() : 'Unknown year')}</div>
                    <div class="movie-runtime"><span class="material-icons schedule" aria-hidden="true"></span><span>${film.RunTimeTicks ? `${Math.round(film.RunTimeTicks / 6e8)} min` : 'Unknown runtime'}</span></div></div>
                <div class="movie-watched-date">Watched on ${lastPlayed(film) ? watchedDate(lastPlayed(film)) : 'Unknown date'}</div></div>`;
        return card;
    }

    async function toggleFavourite(button) {
        const film = (await loadPlayed()).movies.find(each => each.Id === button.dataset.id);
        const on = !film.UserData?.IsFavorite;
        markOwn(film.Id);
        button.disabled = true;
        try {
            await jf(`/UserFavoriteItems/${film.Id}?userId=${userId()}`, { method: on ? 'POST' : 'DELETE' });
            film.UserData.IsFavorite = on;
            delete drawn.statistics;
            button.classList.toggle('favorited', on);
            button.setAttribute('aria-pressed', String(on));
            button.firstElementChild.className = `material-icons ${on ? 'favorite' : 'favorite_border'}`;
        } catch (error) {
            warn('Could not save the favourite', error);
            toast('Could not update the favourite', true);
        } finally { button.disabled = false; }
    }

    // ── Statistics ─────────────────────────────────────────────────────────────────────────────────────────────────
    let chartReady = null;
    /** Chart.js is asked for when Statistics is first opened. The numbers and lists do not wait on it being there. */
    function loadChart() {
        if (window.Chart) return Promise.resolve();
        return chartReady ??= new Promise((resolve, reject) => {
            document.head.append(el('script', { src: CHART_JS, integrity: CHART_HASH, crossorigin: 'anonymous', onload: resolve, onerror: reject }));
        }).catch(() => {
            chartReady = null;
            warn('Chart.js could not be loaded, so the charts are left out');
        });
    }

    const statsRoot = () => $('[data-tab="statistics"]:not(button)');
    async function drawStatistics() {
        statsRoot().dataset.ready = 'false';
        $('.loading-container').innerHTML = LOADING;
        const [data] = await Promise.all([loadPlayed(), loadChart()]);
        return () => {
            const root = statsRoot();
            root.dataset.ready = 'true'; // Shown first: a chart takes its size from the page.
            charts.render(root, { progress: data.shows, movies: data.movies });
            root.querySelector('.stats-charts-grid').style.display = window.Chart ? '' : 'none';
        };
    }

    async function showsModal() {
        const shows = charts.rank((await loadPlayed()).shows);
        openModal({
            id: 'all-shows-modal', title: 'All Watched Shows',
            content: `<div class="all-shows-list">${shows.map((show, index) => `<div class="all-show-item"><div class="show-rank">${index + 1}</div><div class="show-info">
                <div class="show-name">${escape(show.name)}</div><div class="show-episodes">${charts.formatHours(show.watchedRuntimeTicks)} · ${show.episodesWatched} of ${show.totalEpisodes} episodes (${show.percentage}%)</div>
                </div></div>`).join('') || '<div class="no-shows-message">No shows watched yet</div>'}</div>`
        });
    }

    // From KefinTweaks' statistics.js: what the watched titles say about when they were watched. Marks within a minute of
    // each other were made by hand and are left out of the charts.
    const charts = (() => {
        // Tunable thresholds (ms / ticks)
        const BULK_MARK_WINDOW_MS = 60 * 1000; // ±1 minute consecutive cluster
        const BINGE_MAX_SPAN_MS = 12 * 60 * 60 * 1000; // 12 hours watch span
        const BINGE_MIN_RUNTIME_MS = 4 * 60 * 60 * 1000; // 4 hours of content
        const BINGE_MAX_IDLE_GAP_MS = 4 * 60 * 60 * 1000; // max gap between end of one and start of next
        const TICKS_PER_MS = 10000; // 1 tick = 100 ns → 10_000 ticks per ms
        const BINGE_MIN_RUNTIME_TICKS = BINGE_MIN_RUNTIME_MS * TICKS_PER_MS;
        const FALLBACK_MOVIE_RUNTIME_TICKS = 2 * 60 * 60 * 1000 * TICKS_PER_MS; // 2h
        const FALLBACK_EPISODE_RUNTIME_TICKS = 1 * 60 * 60 * 1000 * TICKS_PER_MS; // 1h
        const MIN_STREAK_DAYS = 2;
        const MAX_STREAKS_SHOWN = 10;
        const MAX_BINGES_SHOWN = 10;
        const MAX_FAVORITES_SHOWN = 12;

        const ACTIVITY_RANGES = [
            { key: '30d', label: '30d', days: 30 },
            { key: '90d', label: '90d', days: 90 },
            { key: '1y', label: '1y', days: 365 },
            { key: 'all', label: 'All', days: null }
        ];
        const DEFAULT_ACTIVITY_RANGE = '30d';

        let selectedActivityRange = DEFAULT_ACTIVITY_RANGE;
        let lastActivityEvents = [];

        const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        const CHART_COLORS = {
            primary: 'rgba(100, 181, 246, 0.85)',
            primaryFill: 'rgba(100, 181, 246, 0.25)',
            grid: 'rgba(255, 255, 255, 0.08)',
            text: 'rgba(255, 255, 255, 0.7)'
        };

        /** @type {import('chart.js').Chart[]} */
        let chartInstances = [];

        function ticksToMs(ticks) {
            return (Number(ticks) || 0) / TICKS_PER_MS;
        }

        function effectiveRunTimeTicks(event) {
            const ticks = Number(event.runTimeTicks) || 0;
            if (ticks > 0) return ticks;
            return event.type === 'Movie' ? FALLBACK_MOVIE_RUNTIME_TICKS : FALLBACK_EPISODE_RUNTIME_TICKS;
        }

        function localDayKey(date) {
            const y = date.getFullYear();
            const m = String(date.getMonth() + 1).padStart(2, '0');
            const d = String(date.getDate()).padStart(2, '0');
            return `${y}-${m}-${d}`;
        }

        function parseLocalDayKey(key) {
            const [y, m, d] = key.split('-').map(Number);
            return new Date(y, m - 1, d);
        }

        function formatDayKey(key) {
            const dt = parseLocalDayKey(key);
            return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        }

        function formatHours(ticks) {
            const hours = ticksToMs(ticks) / (60 * 60 * 1000);
            return `${hours.toFixed(1)} hours`;
        }

        function formatHoursValue(hours) {
            return `${Number(hours).toFixed(1)} hours`;
        }

        function formatDayMonth(date) {
            return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        }

        function formatTimeOnly(date) {
            return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        }

        function mediaTypeIcon(type) {
            if (type === 'Movie') return 'movie';
            if (type === 'Series') return 'tv';
            return 'tv'; // Episode
        }

        function buildRawEvents(progressList, movies) {
            const events = [];

            (movies || []).forEach((movie) => {
                const key = movie?.UserData?.LastPlayedDate;
                if (!key) return;
                const at = new Date(key);
                if (Number.isNaN(at.getTime())) return;
                events.push({
                    at,
                    itemId: movie.Id,
                    name: movie.Name || 'Movie',
                    type: 'Movie',
                    lastPlayedKey: String(key),
                    runTimeTicks: movie.RunTimeTicks || 0
                });
            });

            (progressList || []).forEach((progress) => {
                const seriesId = progress?.series?.Id;
                const seriesName = progress?.series?.Name || '';
                const source = Array.isArray(progress.episodes) && progress.episodes.length
                    ? progress.episodes
                    : (progress.playEvents || []);

                source.forEach((ep) => {
                    const key = ep?.UserData?.LastPlayedDate || ep?.LastPlayedDate;
                    const played = ep?.UserData ? ep.UserData.Played === true : !!key;
                    if (!played || !key) return;
                    const at = new Date(key);
                    if (Number.isNaN(at.getTime())) return;
                    events.push({
                        at,
                        itemId: ep.Id,
                        name: ep.Name || 'Episode',
                        type: 'Episode',
                        seriesId,
                        seriesName,
                        season: ep.ParentIndexNumber != null ? ep.ParentIndexNumber : null,
                        episode: ep.IndexNumber != null ? ep.IndexNumber : null,
                        lastPlayedKey: String(key),
                        runTimeTicks: ep.RunTimeTicks || 0
                    });
                });
            });

            events.sort((a, b) => a.at - b.at);
            return events;
        }

        /**
         * Drop clusters of 2+ events within BULK_MARK_WINDOW_MS of consecutive neighbors.
         */
        function stripBulkMarkClusters(events) {
            if (!events.length) return [];
            const sorted = events.slice().sort((a, b) => a.at - b.at);
            const kept = [];
            let cluster = [sorted[0]];

            const flush = () => {
                if (cluster.length === 1) kept.push(cluster[0]);
                // size >= 2 → bulk mark anomaly, discard
                cluster = [];
            };

            for (let i = 1; i < sorted.length; i++) {
                const prev = cluster[cluster.length - 1];
                const cur = sorted[i];
                if (cur.at - prev.at <= BULK_MARK_WINDOW_MS) {
                    cluster.push(cur);
                } else {
                    flush();
                    cluster = [cur];
                }
            }
            flush();
            return kept;
        }

        function startOfLocalDay(date) {
            const d = new Date(date);
            d.setHours(0, 0, 0, 0);
            return d;
        }

        function startOfLocalWeek(date) {
            const d = startOfLocalDay(date);
            d.setDate(d.getDate() - d.getDay()); // Sunday start
            return d;
        }

        function startOfLocalMonth(date) {
            return new Date(date.getFullYear(), date.getMonth(), 1);
        }

        function addDays(date, n) {
            const d = new Date(date);
            d.setDate(d.getDate() + n);
            return d;
        }

        function resolveActivityRange(rangeKey) {
            const def = ACTIVITY_RANGES.find((r) => r.key === rangeKey) || ACTIVITY_RANGES[0];
            const end = startOfLocalDay(new Date());
            if (def.days == null) {
                return { key: def.key, start: null, end, label: def.label };
            }
            return {
                key: def.key,
                start: addDays(end, -(def.days - 1)),
                end,
                label: def.label
            };
        }

        function filterEventsByRange(events, range) {
            if (!range.start) return events.slice();
            const startMs = range.start.getTime();
            const endMs = range.end.getTime() + (24 * 60 * 60 * 1000) - 1;
            return events.filter((e) => {
                const t = e.at.getTime();
                return t >= startMs && t <= endMs;
            });
        }

        /**
         * Adaptive buckets: ≤90d daily, ≤2y weekly, else monthly.
         */
        function resolveBucket(rangeKey, filteredEvents, rangeEnd) {
            const def = ACTIVITY_RANGES.find((r) => r.key === rangeKey);
            let spanDays;
            if (def?.days != null) {
                spanDays = def.days;
            } else if (filteredEvents.length) {
                const oldest = filteredEvents.reduce((min, e) => (e.at < min ? e.at : min), filteredEvents[0].at);
                spanDays = Math.max(1, Math.round((rangeEnd - startOfLocalDay(oldest)) / (24 * 60 * 60 * 1000)) + 1);
            } else {
                spanDays = 30;
            }
            if (spanDays <= 90) return 'day';
            if (spanDays <= 730) return 'week';
            return 'month';
        }

        function bucketStart(date, bucket) {
            if (bucket === 'week') return startOfLocalWeek(date);
            if (bucket === 'month') return startOfLocalMonth(date);
            return startOfLocalDay(date);
        }

        function nextBucket(date, bucket) {
            if (bucket === 'week') return addDays(date, 7);
            if (bucket === 'month') return new Date(date.getFullYear(), date.getMonth() + 1, 1);
            return addDays(date, 1);
        }

        function formatBucketLabel(date, bucket) {
            if (bucket === 'month') {
                return date.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
            }
            if (bucket === 'week') {
                return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
            }
            return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        }

        function bucketSubtitle(bucket) {
            if (bucket === 'week') return 'Items by last played week';
            if (bucket === 'month') return 'Items by last played month';
            return 'Items by last played day';
        }

        function buildPlaysOverTimeSeries(events, rangeKey = selectedActivityRange) {
            const range = resolveActivityRange(rangeKey);
            const filtered = filterEventsByRange(events, range);
            const bucket = resolveBucket(range.key, filtered, range.end);

            if (!filtered.length && !range.start) {
                return { labels: [], values: [], bucket, rangeKey: range.key };
            }

            const end = range.end;
            let start = range.start;
            if (!start) {
                if (!filtered.length) {
                    return { labels: [], values: [], bucket, rangeKey: range.key };
                }
                const oldest = filtered.reduce((min, e) => (e.at < min ? e.at : min), filtered[0].at);
                start = bucketStart(oldest, bucket);
            } else {
                start = bucketStart(start, bucket);
            }

            const counts = Object.create(null);
            filtered.forEach((e) => {
                const key = localDayKey(bucketStart(e.at, bucket));
                counts[key] = (counts[key] || 0) + 1;
            });

            const labels = [];
            const values = [];
            let cursor = new Date(start);
            const endBucket = bucketStart(end, bucket);
            while (cursor <= endBucket) {
                const key = localDayKey(cursor);
                labels.push(formatBucketLabel(cursor, bucket));
                values.push(counts[key] || 0);
                cursor = nextBucket(cursor, bucket);
            }

            return { labels, values, bucket, rangeKey: range.key };
        }

        function buildWeekdayCounts(events) {
            const values = new Array(7).fill(0);
            events.forEach((e) => {
                values[e.at.getDay()] += 1;
            });
            return values;
        }

        function buildHourCounts(events) {
            const values = new Array(24).fill(0);
            events.forEach((e) => {
                values[e.at.getHours()] += 1;
            });
            return values;
        }

        function hourLabel(h) {
            if (h === 0) return '12am';
            if (h === 12) return '12pm';
            if (h < 12) return `${h}am`;
            return `${h - 12}pm`;
        }

        function buildMonthCounts(events) {
            const values = new Array(12).fill(0);
            events.forEach((e) => {
                values[e.at.getMonth()] += 1;
            });
            return values;
        }

        function formatSeasonEpisode(season, episode) {
            if (season == null || episode == null) return null;
            const e = String(Number(episode)).padStart(2, '0');
            return `${Number(season)}x${e}`;
        }

        function eventDisplayName(e) {
            if (e.type === 'Episode' || e.seriesName) {
                const se = formatSeasonEpisode(e.season, e.episode);
                const series = e.seriesName || 'Series';
                const epName = e.name || 'Episode';
                if (se) return `${series} - ${se} - ${epName}`;
                return `${series} - ${epName}`;
            }
            return e.name;
        }

        function formatDurationShort(ticks) {
            const ms = ticksToMs(ticks);
            const minutes = Math.round(ms / 60000);
            if (minutes < 60) return `${minutes}m`;
            const h = Math.floor(minutes / 60);
            const m = minutes % 60;
            return m ? `${h}h ${m}m` : `${h}h`;
        }

        function computeStreaks(events) {
            if (!events.length) return [];
            const byDay = Object.create(null);
            events.forEach((e) => {
                const key = localDayKey(e.at);
                if (!byDay[key]) byDay[key] = [];
                byDay[key].push(e);
            });
            const days = Object.keys(byDay).sort();
            const streaks = [];
            let start = days[0];
            let prev = days[0];
            let len = 1;

            const flush = (endKey, length, startKey) => {
                if (length < MIN_STREAK_DAYS) return;
                const dayKeys = [];
                const cursor = parseLocalDayKey(startKey);
                const endDate = parseLocalDayKey(endKey);
                while (cursor <= endDate) {
                    dayKeys.push(localDayKey(cursor));
                    cursor.setDate(cursor.getDate() + 1);
                }
                const items = [];
                dayKeys.forEach((dk) => {
                    (byDay[dk] || []).forEach((e) => {
                        items.push({
                            name: eventDisplayName(e),
                            at: e.at,
                            dayKey: dk
                        });
                    });
                });
                items.sort((a, b) => b.at - a.at);
                streaks.push({
                    startKey: startKey,
                    endKey: endKey,
                    days: length,
                    items
                });
            };

            for (let i = 1; i < days.length; i++) {
                const prevDate = parseLocalDayKey(prev);
                const curDate = parseLocalDayKey(days[i]);
                const diffDays = Math.round((curDate - prevDate) / (24 * 60 * 60 * 1000));
                if (diffDays === 1) {
                    len += 1;
                    prev = days[i];
                } else {
                    flush(prev, len, start);
                    start = days[i];
                    prev = days[i];
                    len = 1;
                }
            }
            flush(prev, len, start);

            streaks.sort((a, b) => b.days - a.days || b.endKey.localeCompare(a.endKey));
            return streaks.slice(0, MAX_STREAKS_SHOWN);
        }

        function estimatedStartMs(event) {
            return event.at.getTime() - ticksToMs(effectiveRunTimeTicks(event));
        }

        function idleGapMs(prevEvent, nextEvent) {
            // Gap from when prev finished (LastPlayedDate) to when next started (LastPlayedDate − runtime)
            return estimatedStartMs(nextEvent) - prevEvent.at.getTime();
        }

        /**
         * Greedy binge windows: consecutive idle ≤ 4h, overall span ≤ 12h, content runtime ≥ 4h.
         */
        function computeBinges(events) {
            if (!events.length) return [];
            const sorted = events.slice().sort((a, b) => a.at - b.at);
            const binges = [];
            let i = 0;

            while (i < sorted.length) {
                let end = i;
                let runtimeTicks = effectiveRunTimeTicks(sorted[i]);

                while (end + 1 < sorted.length) {
                    const next = sorted[end + 1];
                    if ((next.at - sorted[i].at) > BINGE_MAX_SPAN_MS) break;
                    if (idleGapMs(sorted[end], next) > BINGE_MAX_IDLE_GAP_MS) break;
                    end += 1;
                    runtimeTicks += effectiveRunTimeTicks(sorted[end]);
                }

                if (runtimeTicks >= BINGE_MIN_RUNTIME_TICKS) {
                    const slice = sorted.slice(i, end + 1);
                    binges.push({
                        start: slice[0].at,
                        end: slice[slice.length - 1].at,
                        itemCount: slice.length,
                        runtimeTicks,
                        items: slice.map((e) => ({
                            name: eventDisplayName(e),
                            at: e.at,
                            type: e.type,
                            runTimeTicks: effectiveRunTimeTicks(e)
                        }))
                    });
                    i = end + 1;
                } else {
                    i += 1;
                }
            }

            binges.sort((a, b) => b.end - a.end);
            return binges.slice(0, MAX_BINGES_SHOWN);
        }

        function computeFavoriteRecents(progressList, movies) {
            const items = [];

            (movies || []).forEach((movie) => {
                if (!movie?.UserData?.IsFavorite) return;
                const key = movie.UserData.LastPlayedDate;
                if (!key) return;
                const at = new Date(key);
                if (Number.isNaN(at.getTime())) return;
                items.push({
                    id: movie.Id,
                    name: movie.Name || 'Movie',
                    type: 'Movie',
                    at
                });
            });

            (progressList || []).forEach((progress) => {
                if (!progress?.series?.UserData?.IsFavorite) return;
                const series = progress.series;
                let at = null;
                const source = Array.isArray(progress.episodes) && progress.episodes.length
                    ? progress.episodes
                    : (progress.playEvents || []);
                source.forEach((ep) => {
                    const key = ep?.UserData?.LastPlayedDate || ep?.LastPlayedDate;
                    if (!key) return;
                    const d = new Date(key);
                    if (Number.isNaN(d.getTime())) return;
                    if (!at || d > at) at = d;
                });
                if (!at && series.UserData?.LastPlayedDate) {
                    const d = new Date(series.UserData.LastPlayedDate);
                    if (!Number.isNaN(d.getTime())) at = d;
                }
                if (!at) return;
                items.push({
                    id: series.Id,
                    name: series.Name || 'Series',
                    type: 'Series',
                    at
                });
            });

            items.sort((a, b) => b.at - a.at);
            return items.slice(0, MAX_FAVORITES_SHOWN);
        }

        function destroyCharts() {
            chartInstances.forEach((chart) => {
                try {
                    chart.destroy();
                } catch (_) { /* ignore */ }
            });
            chartInstances = [];
        }

        function baseChartOptions(extra = {}) {
            return {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        backgroundColor: 'rgba(20, 20, 20, 0.9)',
                        titleColor: '#fff',
                        bodyColor: '#fff'
                    }
                },
                scales: {
                    x: {
                        ticks: { color: CHART_COLORS.text, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
                        grid: { color: CHART_COLORS.grid }
                    },
                    y: {
                        beginAtZero: true,
                        ticks: { color: CHART_COLORS.text, precision: 0 },
                        grid: { color: CHART_COLORS.grid }
                    }
                },
                ...extra
            };
        }

        function createLineChart(canvas, labels, values, label) {
            if (!window.Chart || !canvas) return null;
            const ctx = canvas.getContext('2d');
            const gradient = ctx.createLinearGradient(0, 0, 0, canvas.parentElement?.clientHeight || 220);
            gradient.addColorStop(0, 'rgba(100, 181, 246, 0.45)');
            gradient.addColorStop(1, 'rgba(100, 181, 246, 0.02)');
            const lastIndex = Math.max(0, labels.length - 1);

            const chart = new window.Chart(ctx, {
                type: 'line',
                data: {
                    labels,
                    datasets: [{
                        label,
                        data: values,
                        borderColor: 'rgba(100, 181, 246, 1)',
                        backgroundColor: gradient,
                        fill: 'origin',
                        tension: 0.35,
                        pointRadius: 0,
                        pointHoverRadius: 4,
                        borderWidth: 2.5,
                        cubicInterpolationMode: 'monotone'
                    }]
                },
                options: baseChartOptions({
                    interaction: { mode: 'index', intersect: false },
                    elements: { line: { borderJoinStyle: 'round' } },
                    scales: {
                        x: {
                            ticks: {
                                color: CHART_COLORS.text,
                                maxRotation: 0,
                                autoSkip: true,
                                maxTicksLimit: 12
                            },
                            grid: { color: CHART_COLORS.grid },
                            afterBuildTicks(axis) {
                                if (lastIndex <= 0) return;
                                const byValue = new Map();
                                (axis.ticks || []).forEach((t) => byValue.set(t.value, t));
                                byValue.set(0, { value: 0 });
                                byValue.set(lastIndex, { value: lastIndex });
                                axis.ticks = Array.from(byValue.values()).sort((a, b) => a.value - b.value);
                            }
                        },
                        y: {
                            beginAtZero: true,
                            ticks: { color: CHART_COLORS.text, precision: 0 },
                            grid: { color: CHART_COLORS.grid }
                        }
                    }
                })
            });
            chartInstances.push(chart);
            return chart;
        }

        function createBarChart(canvas, labels, values, label) {
            if (!window.Chart || !canvas) return null;
            const chart = new window.Chart(canvas.getContext('2d'), {
                type: 'bar',
                data: {
                    labels,
                    datasets: [{
                        label,
                        data: values,
                        backgroundColor: CHART_COLORS.primary,
                        borderRadius: 3,
                        maxBarThickness: 28
                    }]
                },
                options: baseChartOptions()
            });
            chartInstances.push(chart);
            return chart;
        }

        function getSeriesWatchedRuntimeTicks(progress) {
            if (!progress) return 0;
            const source = Array.isArray(progress.episodes) && progress.episodes.length
                ? progress.episodes
                : (progress.playEvents || []);
            if (source.length) {
                let totalTicks = 0;
                source.forEach((ep) => {
                    const key = ep?.UserData?.LastPlayedDate || ep?.LastPlayedDate;
                    const played = ep?.UserData ? ep.UserData.Played === true : !!key;
                    if (!played) return;
                    totalTicks += Number(ep.RunTimeTicks) || 0;
                });
                return totalTicks;
            }
            if (typeof progress.watchedRuntime === 'number' && progress.watchedRuntime > 0) {
                return Math.round(progress.watchedRuntime * 10000000);
            }
            return 0;
        }

        function rank(list) {
            return list
                .map((progress) => ({
                    name: progress.series?.Name || 'Unknown',
                    episodesWatched: progress.watchedCount || 0,
                    totalEpisodes: progress.totalEpisodes || 0,
                    percentage: progress.percentage || 0,
                    seriesId: progress.series?.Id,
                    watchedRuntimeTicks: getSeriesWatchedRuntimeTicks(progress)
                }))
                .sort((a, b) => {
                    const tickDiff = b.watchedRuntimeTicks - a.watchedRuntimeTicks;
                    if (tickDiff !== 0) return tickDiff;
                    return (b.episodesWatched || 0) - (a.episodesWatched || 0);
                });
        }

        function calculateSummary(progressData, movies) {
            const list = progressData || [];
            const seriesStarted = list.length;
            const seriesWatched = list.filter((p) => p.percentage === 100).length;
            const episodesWatched = list.reduce((total, p) => total + (p.watchedCount || 0), 0);
            const moviesWatched = (movies || []).length;

            let totalTicks = 0;
            (movies || []).forEach((movie) => {
                totalTicks += Number(movie.RunTimeTicks) || 0;
            });
            list.forEach((progress) => {
                totalTicks += getSeriesWatchedRuntimeTicks(progress);
            });
            const hoursWatched = Math.round(totalTicks / 10000000 / 3600);

            const topShows = rank(list).slice(0, 5);

            return { seriesStarted, seriesWatched, episodesWatched, moviesWatched, hoursWatched, topShows };
        }

        function updateSummaryCards(root, stats) {
            const setText = (id, value) => {
                const el = root.querySelector(`#${id}`) || document.getElementById(id);
                if (el) el.textContent = Number(value).toLocaleString();
            };
            setText('stat-series-started', stats.seriesStarted);
            setText('stat-series-watched', stats.seriesWatched);
            setText('stat-episodes-watched', stats.episodesWatched);
            setText('stat-movies-watched', stats.moviesWatched);
            setText('stat-hours-watched', stats.hoursWatched);

            const topShowsList = root.querySelector('#top-shows-list') || document.getElementById('top-shows-list');
            if (!topShowsList) return;
            if (!stats.topShows.length) {
                topShowsList.innerHTML = '<div class="top-show-item"><div class="top-show-name">No shows watched yet</div></div>';
                return;
            }
            topShowsList.innerHTML = stats.topShows.map((show, index) => {
                const rank = index + 1;
                const rankClass = rank <= 3 ? ` rank-${rank}` : '';
                const episodesText = show.episodesWatched === 1 ? 'episode' : 'episodes';
                const timeLabel = formatHours(show.watchedRuntimeTicks || 0);
                const progressLabel = window.innerWidth >= 900 ? `${timeLabel} · ${show.episodesWatched} of ${show.totalEpisodes} ${episodesText} (${show.percentage}%)` : `${timeLabel}`;

                return `
                    <div class="top-show-item${rankClass}">
                        <div class="show-rank">${rank}</div>
                        <div class="top-show-name" title="${escape(show.name)}">${escape(show.name)}</div>
                        <div class="top-show-episodes">${progressLabel}</div>
                    </div>
                `;
            }).join('');
        }

        function chartsGridHtml() {
            const chips = ACTIVITY_RANGES.map((r) => `
                <button type="button" class="stats-range-chip${r.key === selectedActivityRange ? ' is-active' : ''}" data-range="${r.key}">${r.label}</button>
            `).join('');
            return `
                <div class="stats-chart-card stats-chart-wide">
                    <div class="stats-chart-header">
                        <div>
                            <div class="stats-chart-title">Activity over time</div>
                            <div class="stats-chart-subtitle" id="stats-over-time-subtitle">Items by last played day</div>
                        </div>
                        <div class="stats-range-chips" id="stats-over-time-range" role="group" aria-label="Activity range">${chips}</div>
                    </div>
                    <div class="stats-chart-canvas-wrap"><canvas id="stats-chart-over-time"></canvas></div>
                </div>
                <div class="stats-chart-card">
                    <div class="stats-chart-title">Activity by day</div>
                    <div class="stats-chart-canvas-wrap"><canvas id="stats-chart-by-day"></canvas></div>
                </div>
                <div class="stats-chart-card">
                    <div class="stats-chart-title">Activity by month</div>
                    <div class="stats-chart-canvas-wrap"><canvas id="stats-chart-by-month"></canvas></div>
                </div>
                <div class="stats-chart-card stats-chart-wide">
                    <div class="stats-chart-title">Activity by hour</div>
                    <div class="stats-chart-canvas-wrap"><canvas id="stats-chart-by-hour"></canvas></div>
                </div>
            `;
        }

        function ensureExtendedMarkup(root) {
            let container = root.querySelector('#stats-activity-section');
            if (!container) {
                container = document.createElement('div');
                container.id = 'stats-activity-section';
                container.className = 'stats-activity-section';
                container.innerHTML = `
                    <div class="stats-charts-grid"></div>
                    <div class="stats-lists-grid">
                        <div class="stats-list-card">
                            <div class="stats-list-header">
                                <span class="material-icons local_fire_department"></span>
                                <span>Watch streaks</span>
                            </div>
                            <div class="stats-list-body" id="stats-streaks-list"></div>
                        </div>
                        <div class="stats-list-card">
                            <div class="stats-list-header">
                                <span class="material-icons weekend"></span>
                                <span>Binge sessions</span>
                            </div>
                            <div class="stats-list-body" id="stats-binges-list"></div>
                        </div>
                        <div class="stats-list-card">
                            <div class="stats-list-header">
                                <span class="material-icons favorite"></span>
                                <span>Recently watched favorites</span>
                            </div>
                            <div class="stats-list-body" id="stats-favorites-list"></div>
                        </div>
                    </div>
                `;
                const statsContainer = root.querySelector('.progress-stats-container') || root;
                statsContainer.appendChild(container);
            }

            const grid = container.querySelector('.stats-charts-grid');
            if (grid) grid.innerHTML = chartsGridHtml();
            bindActivityRangeChips(root);
        }

        function syncRangeChipActive(root) {
            root.querySelectorAll('#stats-over-time-range .stats-range-chip').forEach((btn) => {
                btn.classList.toggle('is-active', btn.dataset.range === selectedActivityRange);
            });
        }

        function renderOverTimeChart(root, events) {
            const canvas = root.querySelector('#stats-chart-over-time');
            if (!canvas || !window.Chart) return;

            // Destroy only the over-time chart instance if present
            chartInstances = chartInstances.filter((chart) => {
                if (chart.canvas === canvas) {
                    try { chart.destroy(); } catch (_) { /* ignore */ }
                    return false;
                }
                return true;
            });

            const overTime = buildPlaysOverTimeSeries(events, selectedActivityRange);
            const subtitle = root.querySelector('#stats-over-time-subtitle');
            if (subtitle) subtitle.textContent = bucketSubtitle(overTime.bucket);
            createLineChart(canvas, overTime.labels, overTime.values, 'Last played');
        }

        function bindActivityRangeChips(root) {
            const group = root.querySelector('#stats-over-time-range');
            if (!group || group.dataset.bound === 'true') return;
            group.dataset.bound = 'true';
            group.addEventListener('click', (e) => {
                const btn = e.target.closest('.stats-range-chip');
                if (!btn || !group.contains(btn)) return;
                const next = btn.dataset.range;
                if (!next || next === selectedActivityRange) return;
                selectedActivityRange = next;
                syncRangeChipActive(root);
                renderOverTimeChart(root, lastActivityEvents);
            });
        }

        function bindExpandableRows(listEl) {
            if (!listEl || listEl.dataset.expandBound === 'true') return;
            listEl.dataset.expandBound = 'true';
            listEl.addEventListener('click', (e) => {
                const header = e.target.closest('.stats-expandable-header');
                if (!header || !listEl.contains(header)) return;
                const row = header.closest('.stats-expandable');
                if (!row) return;
                const open = row.classList.toggle('is-open');
                header.setAttribute('aria-expanded', open ? 'true' : 'false');
            });
        }

        function renderStreaksList(root, streaks) {
            const el = root.querySelector('#stats-streaks-list');
            if (!el) return;
            if (!streaks.length) {
                el.innerHTML = '<div class="stats-list-empty">No streaks of 2+ consecutive days yet</div>';
                return;
            }
            el.innerHTML = streaks.map((s, idx) => {
                const cards = (s.items || []).map((item) => `
                    <div class="stats-detail-card">
                        <div class="stats-detail-card-name" title="${escape(item.name)}">${escape(item.name)}</div>
                        <div class="stats-detail-card-meta">${escape(formatDayMonth(item.at))}</div>
                    </div>
                `).join('');
                return `
                    <div class="stats-list-item stats-expandable" data-streak-index="${idx}">
                        <button type="button" class="stats-expandable-header" aria-expanded="false">
                            <span class="material-icons stats-expand-icon">expand_more</span>
                            <span class="stats-expandable-text">
                                <span class="stats-list-item-title">${s.days} day${s.days === 1 ? '' : 's'}</span>
                                <span class="stats-list-item-meta">${escape(formatDayKey(s.startKey))} → ${escape(formatDayKey(s.endKey))} · ${(s.items || []).length} items</span>
                            </span>
                        </button>
                        <div class="stats-expandable-body">
                            <div class="stats-streak-list">${cards || '<div class="stats-list-empty">No items</div>'}</div>
                        </div>
                    </div>
                `;
            }).join('');
            bindExpandableRows(el);
        }

        function renderBingesList(root, binges) {
            const el = root.querySelector('#stats-binges-list');
            if (!el) return;
            if (!binges.length) {
                el.innerHTML = '<div class="stats-list-empty">No binge sessions (≥4h content within 12h) yet</div>';
                return;
            }
            el.innerHTML = binges.map((b, idx) => {
                const spanHours = (b.end - b.start) / (60 * 60 * 1000);
                const dateLabel = b.end.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
                const meta = `${dateLabel}, ${formatTimeOnly(b.start)} → ${formatTimeOnly(b.end)} spanning ${formatHoursValue(spanHours)}`;
                const grid = (b.items || []).map((item) => `
                    <div class="stats-binge-item">
                        <span class="material-icons stats-media-icon">${mediaTypeIcon(item.type)}</span>
                        <div class="stats-binge-item-body">
                            <div class="stats-binge-item-name" title="${escape(item.name)}">${escape(item.name)}</div>
                            <div class="stats-binge-item-meta">${escape(formatDurationShort(item.runTimeTicks))} · ${escape(formatTimeOnly(item.at))}</div>
                        </div>
                    </div>
                `).join('');
                return `
                    <div class="stats-list-item stats-expandable" data-binge-index="${idx}">
                        <button type="button" class="stats-expandable-header" aria-expanded="false">
                            <span class="material-icons stats-expand-icon">expand_more</span>
                            <span class="stats-expandable-text">
                                <span class="stats-list-item-title">${formatHours(b.runtimeTicks)} · ${b.itemCount} items</span>
                                <span class="stats-list-item-meta">${escape(meta)}</span>
                            </span>
                        </button>
                        <div class="stats-expandable-body">
                            <div class="stats-binge-grid">${grid}</div>
                        </div>
                    </div>
                `;
            }).join('');
            bindExpandableRows(el);
        }

        function renderFavoritesList(root, favorites) {
            const el = root.querySelector('#stats-favorites-list');
            if (!el) return;
            if (!favorites.length) {
                el.innerHTML = '<div class="stats-list-empty">No recently watched favorites</div>';
                return;
            }
            el.innerHTML = favorites.map((f) => `
                <div class="stats-list-item stats-favorite-item" data-item-id="${escape(f.id)}" data-item-type="${escape(f.type)}">
                    <span class="material-icons stats-media-icon">${mediaTypeIcon(f.type)}</span>
                    <div class="stats-favorite-item-body">
                        <div class="stats-list-item-title">${escape(f.name)}</div>
                        <div class="stats-list-item-meta">${escape(f.type)} · ${escape(f.at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}</div>
                    </div>
                </div>
            `).join('');
        }

        function render(root, { progress, movies } = {}) {
            if (!root) {
                return;
            }

            destroyCharts();
            ensureExtendedMarkup(root);

            const progressList = progress || [];
            const movieList = movies || [];

            const summary = calculateSummary(progressList, movieList);
            updateSummaryCards(root, summary);

            const raw = buildRawEvents(progressList, movieList);
            const events = stripBulkMarkClusters(raw);

            lastActivityEvents = events;

            if (!window.Chart) {
                /* The numbers and lists stand on their own. */
            } else {
                renderOverTimeChart(root, events);
                createBarChart(
                    root.querySelector('#stats-chart-by-day'),
                    DAY_LABELS,
                    buildWeekdayCounts(events),
                    'By day'
                );
                createBarChart(
                    root.querySelector('#stats-chart-by-hour'),
                    Array.from({ length: 24 }, (_, h) => hourLabel(h)),
                    buildHourCounts(events),
                    'By hour'
                );
                createBarChart(
                    root.querySelector('#stats-chart-by-month'),
                    MONTH_LABELS,
                    buildMonthCounts(events),
                    'By month'
                );
            }

            renderStreaksList(root, computeStreaks(events));
            renderBingesList(root, computeBinges(events));
            renderFavoritesList(root, computeFavoriteRecents(progressList, movieList));

            resizeCharts();
        }

        function resizeCharts() {
            chartInstances.forEach((chart) => {
                try {
                    chart.resize();
                } catch (_) { /* ignore */ }
            });
        }

        return { render, destroy: destroyCharts, rank, formatHours };
    })();

    // ── Import, export, playlist ───────────────────────────────────────────────────────────────────────────────────
    const MOVED = ['Movie', 'Series', 'Season', 'Episode'];
    const PROVIDERS = ['Imdb', 'Tmdb', 'Tvdb'];
    const NEW_LIST = '| Watchlist |';
    const watchlistItems = () => itemsOf({ Filters: 'Likes', IncludeItemTypes: MOVED.join(','), Fields: 'ProviderIds', EnableImages: 'false' });
    const field = (item, name) => item[name] ?? item[name.toLowerCase()];

    function transferModal() {
        const body = el('div', { class: 'import-export-tab-content' });
        const kept = {}; // each tab is built once, so what is in it survives a look at the others
        const tabs = [['Export', exportTab], ['Import', importTab], ['Playlist Sync', playlistTab]].map(([label, build]) => el('button', {
            type: 'button', class: 'import-export-tab', text: label,
            onclick: event => {
                for (const tab of tabs) tab.classList.toggle('active', tab === event.currentTarget);
                body.replaceChildren(kept[label] ??= build());
            }
        }));
        openModal({ id: 'import-export-modal', content: el('div', { class: 'import-export-modal-content' }, el('div', { class: 'import-export-tabs' }, ...tabs), body) });
        tabs[0].click();
    }
    const note = words => el('p', { class: 'kl-note', text: words });
    const action = (label, run, main) => el('button', { type: 'button', class: `emby-button raised ${main ? 'button-submit' : ''}`, text: label, onclick: run });

    function exportTab() {
        const area = el('textarea', { class: 'kl-area', id: 'export-textarea', readonly: '', placeholder: 'Exported watchlist data will appear here...' });
        const copy = action('Copy to Clipboard', async () => {
            try {
                await navigator.clipboard.writeText(area.value);
                toast('Copied');
            } catch {
                // Browsers allow the clipboard on https only.
                area.select();
                toast(document.execCommand('copy') ? 'Copied' : 'Could not copy. The text is selected, so copy it yourself.');
            }
        });
        copy.disabled = true;
        const run = action('Export Watchlist', async () => {
            run.disabled = true;
            try {
                const items = await watchlistItems();
                area.value = JSON.stringify(items.map(item => ({
                    status: true, Name: item.Name, Type: item.Type,
                    ...Object.fromEntries(PROVIDERS.filter(name => item.ProviderIds?.[name]).map(name => [name, item.ProviderIds[name]])),
                    ...(item.SeriesName && { SeriesName: item.SeriesName }), ...(item.Type === 'Episode' && item.SeasonName && { SeasonName: item.SeasonName })
                })).filter(item => PROVIDERS.some(name => item[name])), null, 2);
                copy.disabled = false;
            } catch (error) {
                warn('Export failed', error);
                toast('Could not export the watchlist', true);
            } finally { run.disabled = false; }
        }, true);
        return el('div', {}, note('Export your watchlist as JSON. The export includes item names and provider IDs (IMDb, TMDB, TVDB). Items without one are left out.'),
            run, area, el('div', { class: 'kl-buttons' }, copy));
    }

    /** What is wrong with it, or nothing. */
    function importProblem(data) {
        if (!Array.isArray(data)) return 'Data must be an array of items.';
        if (!data.length) return 'No items to import.';
        const problems = data.flatMap((item, index) => {
            if (!item || typeof item !== 'object') return [`Item ${index + 1}: must be an object.`];
            if (!MOVED.includes(field(item, 'Type'))) return [`Item ${index + 1}: 'Type' must be one of ${MOVED.join(', ')}.`];
            return PROVIDERS.some(name => field(item, name)) ? [] : [`Item ${index + 1}: needs at least one provider ID (Imdb, Tmdb or Tvdb).`];
        });
        return problems.slice(0, 10).join('\n') + (problems.length > 10 ? `\n... and ${problems.length - 10} more` : '');
    }

    async function importList(data, progress) {
        const library = await itemsOf({ IncludeItemTypes: [...new Set(data.map(item => field(item, 'Type')))].join(','), Fields: 'ProviderIds', EnableImages: 'false', EnableUserData: 'false' });
        await loadListed();
        const byId = new Map();
        for (const item of library) for (const name of PROVIDERS) if (item.ProviderIds?.[name]) byId.set(`${name}:${item.ProviderIds[name]}:${item.Type}`, item);
        const result = { imported: 0, skipped: 0, missing: 0, failed: 0 };
        for (const [index, wanted] of data.entries()) {
            progress(index + 1, field(wanted, 'Name') || `Item ${index + 1}`);
            const item = PROVIDERS.map(name => byId.get(`${name}:${field(wanted, name)}:${field(wanted, 'Type')}`)).find(Boolean);
            if (!item) result.missing++;
            else if (listed.has(plainId(item.Id))) result.skipped++;
            else {
                try {
                    await jf(`/UserItems/${item.Id}/Rating?userId=${userId()}&likes=true`, { method: 'POST' });
                    setListed(item.Id, true, item.Type);
                    result.imported++;
                } catch (error) {
                    warn('Could not import', item.Id, error);
                    result.failed++;
                }
            }
        }
        return result;
    }

    function importTab() {
        const area = el('textarea', { class: 'kl-area', id: 'import-textarea', placeholder: 'Paste your watchlist JSON data here...' });
        const message = el('div', { class: 'kl-message', hidden: '' });
        const say = (words, state) => { message.hidden = !words; message.textContent = words; message.dataset.state = state || ''; };
        let data = null;
        const check = action('Validate & Preview', () => {
            data = null;
            try {
                const read = JSON.parse(area.value);
                const problem = importProblem(read);
                if (problem) say(problem, 'bad');
                else {
                    data = read;
                    say(`${plural(data.length, 'item')} ready to import:\n${data.slice(0, 10).map(item => field(item, 'Name') || 'Unknown').join('\n')}${data.length > 10 ? `\n... and ${data.length - 10} more` : ''}`, 'good');
                }
            } catch (error) { say(`Invalid JSON: ${error.message}`, 'bad'); }
            run.hidden = !data;
        });
        const run = action('Import Watchlist', async () => {
            const buttons = [run, check, clear];
            for (const button of buttons) button.disabled = true;
            try {
                const result = await importList(data, (number, name) => say(`Importing ${number} / ${data.length}: ${name}`));
                say(`Imported: ${result.imported}\nAlready in watchlist: ${result.skipped}\nNot found in library: ${result.missing}\nErrors: ${result.failed}`, result.failed ? 'bad' : 'good');
                void drawPanel();
            } catch (error) {
                warn('Import failed', error);
                say('Import failed. Please try again.', 'bad');
            } finally { for (const button of buttons) button.disabled = false; }
        }, true);
        run.hidden = true;
        area.addEventListener('input', () => { data = null; run.hidden = true; });
        const clear = action('Clear Watchlist', async () => {
            if (!confirm('Are you sure you want to clear your entire watchlist? This action cannot be undone.')) return;
            if (!confirm('This will remove ALL items from your watchlist. Are you absolutely sure?')) return;
            clear.disabled = true;
            try {
                const items = await itemsOf({ Filters: 'Likes', IncludeItemTypes: [...SUPPORTED].join(','), EnableImages: 'false', EnableUserData: 'false' });
                let removed = 0;
                for (const item of items) {
                    try {
                        await jf(`/UserItems/${item.Id}/Rating?userId=${userId()}&likes=false`, { method: 'POST' });
                        setListed(item.Id, false);
                        removed++;
                    } catch (error) { warn('Could not remove', item.Id, error); }
                }
                say(`${plural(removed, 'item')} removed from the watchlist${removed < items.length ? `, ${items.length - removed} could not be` : ''}.`, removed < items.length ? 'bad' : 'good');
                listVersion++;
                void drawPanel();
            } catch (error) {
                warn('Could not clear the watchlist', error);
                say('Could not clear the watchlist. Please try again.', 'bad');
            } finally { clear.disabled = false; }
        });
        clear.classList.add('kl-danger');
        return el('div', {}, note('Paste your watchlist JSON data below. Each item must have at least one provider ID (IMDb, TMDB, or TVDB).'),
            area, message, el('div', { class: 'kl-buttons' }, check, run, clear));
    }

    async function syncPlaylist(id, name) {
        const items = await watchlistItems();
        const shows = new Set(items.filter(item => item.Type === 'Series').map(item => item.Id));
        const seasons = new Set(items.filter(item => item.Type === 'Season').map(item => item.Id));
        // A playlist takes a show as its episodes, so what a listed show or season already brings is not added twice.
        const ids = items.filter(item => !(item.Type !== 'Series' && shows.has(item.SeriesId)) && !(item.Type === 'Episode' && seasons.has(item.SeasonId))).map(item => item.Id);
        if (!ids.length) throw new Error('Your watchlist is empty.');
        if (id) {
            const { Items: old = [] } = await jf(`/Playlists/${id}/Items?userId=${userId()}`, { skipCache: true });
            for (const some of chunksOf(old.map(item => item.PlaylistItemId).filter(Boolean), 75)) {
                await jf(`/Playlists/${id}/Items?entryIds=${some.join(',')}`, { method: 'DELETE' });
            }
        } else id = (await jf('/Playlists', { method: 'POST', body: { Name: name, UserId: userId(), Ids: [] } })).Id;
        for (const some of chunksOf(ids, 75)) await jf(`/Playlists/${id}/Items?ids=${some.join(',')}&userId=${userId()}`, { method: 'POST' });
    }

    function playlistTab() {
        const select = el('select', { class: 'kl-input', 'aria-label': 'Choose Playlist' });
        const message = el('div', { class: 'kl-message', hidden: '' });
        const say = (words, state) => { message.hidden = !words; message.textContent = words; message.dataset.state = state || ''; };
        const load = async wanted => {
            sync.disabled = true;
            try {
                const lists = (await itemsOf({ IncludeItemTypes: 'Playlist', Fields: 'ChildCount', EnableImages: 'false', SortBy: 'SortName' }));
                select.replaceChildren(el('option', { value: '', text: 'New...' }), ...lists.map(list => el('option', { value: list.Id, 'data-name': list.Name, text: `${list.Name} (${list.ChildCount || 0})` })));
                select.value = lists.find(list => list.Name === (wanted || NEW_LIST))?.Id || '';
                sync.disabled = false;
            } catch (error) {
                warn('Could not load the playlists', error);
                say('Could not load the playlists.', 'bad');
            }
        };
        const sync = action('Sync Playlist', () => {
            const id = select.value;
            const name = el('input', { type: 'text', class: 'kl-input', value: NEW_LIST, 'aria-label': 'Playlist name' });
            const content = el('div', {}, note(id ? 'This will set the items in the playlist to be the items in your watchlist. Any items on this playlist which are not in your watchlist will be removed.'
                : 'A new playlist will be created containing the items currently on your watchlist.'),
            id ? el('p', { text: `Playlist: ${select.selectedOptions[0].dataset.name}` }) : name);
            const confirmed = action('Confirm', async () => {
                const label = id ? select.selectedOptions[0].dataset.name : name.value.trim();
                if (!label) { name.focus(); return; }
                confirmed.disabled = true;
                try {
                    await syncPlaylist(id, label);
                    say(`Playlist "${label}" now matches your watchlist.`, 'good');
                } catch (error) {
                    warn('Playlist sync failed', error);
                    say(`Could not sync the playlist. ${error.message || ''}`, 'bad');
                }
                modal.close();
                void load(label);
            }, true);
            const modal = openModal({ id: 'playlist-sync-confirm-modal', title: id ? 'Sync Existing Playlist' : 'Create Playlist From Watchlist', content, footer: [confirmed, action('Cancel', () => modal.close())] });
        }, true);
        void load();
        return el('div', {}, note('Sync your watchlist directly to a Jellyfin playlist. We will overwrite the playlist with the items currently on your watchlist.'),
            el('label', { class: 'kl-label', text: 'Choose Playlist' }), select, note(`Default: ${NEW_LIST}. Choose "New..." to create a fresh playlist.`),
            el('div', { class: 'kl-buttons' }, sync, action('Refresh List', () => { say(''); void load(); })), message);
    }

    // ── Drawing ────────────────────────────────────────────────────────────────────────────────────────────────────
    const listDraw = kind => async () => {
        const host = $(`${LISTS[kind].tab} .kl-list`);
        if (!host.children.length) host.innerHTML = LOADING;
        await loadPlayed();
        return () => drawList(kind);
    };
    const DRAW = { watchlist: drawWatchlist, progress: listDraw('progress'), history: listDraw('history'), statistics: drawStatistics };

    /** Draws the open view if what it shows has changed. Answers whether it is right now. */
    async function drawPanel() {
        if (!panel?.isConnected) return false;
        if (!$('.watchlist-tabs')) buildShell();
        for (const tab of panel.querySelectorAll(':scope > [data-tab], .watchlist-tabs button')) tab.classList.toggle('active', tab.dataset.tab === view);
        const now = view;
        const version = now === 'watchlist' ? listVersion : playVersion;
        if (drawn[now] === version) return true;
        const turn = drawing[now] = (drawing[now] || 0) + 1;
        drawn[now] = version;
        try {
            const fill = await DRAW[now]();
            if (!panel?.isConnected) return false;
            if (turn !== drawing[now]) return false;
            // Charts take their size from the page, so they wait until they are on it.
            if (now === 'statistics' && view !== now) { delete drawn[now]; return false; }
            await fill();
            return true;
        } catch (error) {
            if (turn === drawing[now]) delete drawn[now];
            if (error?.name === 'AbortError' || !panel?.isConnected) return false;
            warn('Could not draw', now, error);
            const host = $(now === 'watchlist' ? '.watchlist-progressive-results' : now === 'statistics' ? '.loading-container' : `${LISTS[now].tab} .kl-list`);
            host.innerHTML = '<div class="loading-message">Could not load this. Open the tab again to retry.</div>';
            return false;
        }
    }

    /** Removed titles stay on the open tab until it is shown again, so a mistaken press can be undone in place. */
    function installTab() {
        const seen = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) void drawPanel();
        });
        JE.nativeTabs?.register('kefin-watchlist', 'Watchlist', root => {
            seen.disconnect();
            panel = el('div', { class: 'sections watchlist' });
            drawn = {};
            // First and empty: Jellyfin Enhanced draws its loading blocks in it.
            root.replaceChildren(panel);
            seen.observe(panel);
        }, 'bookmark');
    }

    // ── A watched title leaves the watchlist, and so does a season or show whose last episode was watched ──────────
    async function onWatched(id) {
        if (listed.has(plainId(id))) await saveListed(id, false, listed.get(plainId(id)));
        const types = new Set(listed.values());
        if (!types.has('Series') && !types.has('Season')) return;
        const item = await JE.helpers.getItemCached(id);
        for (const parent of [item?.SeasonId, item?.SeriesId]) {
            if (!parent || !listed.has(plainId(parent))) continue;
            const fresh = await JE.helpers.getItemCached(parent, { forceRefresh: true });
            if (fresh?.UserData?.Played) await saveListed(parent, false, fresh.Type);
        }
    }

    function installMessages() {
        ApiClient.subscribe?.(['UserDataChanged'], async message => {
            const data = message?.Data;
            if (!data?.UserDataList || plainId(data.UserId) !== plainId(userId())) return;
            // Progress reports of a running title change nothing that is counted, and a change made on the tab is already on
            // it. Such a message names the folders above the title too, so one known id speaks for all of it.
            const ours = data.UserDataList.some(entry => isOwn(entry.ItemId));
            if (!ours && data.UserDataList.some(entry => entry.Played || !entry.PlaybackPositionTicks)) playVersion++;
            await loadListed();
            for (const entry of data.UserDataList) {
                setListed(entry.ItemId, entry.Likes === true);
                if (entry.Played) await onWatched(entry.ItemId).catch(error => warn('Could not update the watchlist', error));
            }
        });
    }

    // ── Breadcrumbs: everything shown is in the item the page already has; lists are asked for on a press ──────────
    let crumbs = null;
    let popover = null;

    function closePopover() {
        popover?.remove();
        popover = null;
    }

    async function openLibrary(item) {
        let query = '';
        try {
            const ancestors = await jf(`/Items/${item.Id}/Ancestors?userId=${userId()}`, { cacheKey: `kefin-lite:ancestors:${item.Id}` });
            const library = ancestors.find(each => each.Type === 'CollectionFolder');
            if (library) query = `?topParentId=${library.Id}&serverId=${ApiClient.serverId()}`;
        } catch (error) { debug('no library for', item.Id, error); }
        location.hash = `#/${item.Type === 'Movie' ? 'movies' : 'tv'}${query}`;
    }

    async function openSeasons(anchor, seriesId, currentId) {
        const wasOpen = popover?.dataset.for === anchor.textContent;
        closePopover();
        if (wasOpen) return;
        const { Items: seasons = [] } = await jf(`/Shows/${seriesId}/Seasons?userId=${userId()}`, { cacheKey: `kefin-lite:seasons:${seriesId}` });
        if (!anchor.isConnected || !seasons.length) return;
        if (seasons.length === 1) { location.hash = detailsHref(seasons[0].Id); return; }
        closePopover();
        popover = el('div', { class: 'kl-popover' }, ...seasons.map(season => el('a', {
            href: detailsHref(season.Id), text: season.Name, class: season.Id === currentId ? 'kl-current' : ''
        })));
        popover.dataset.for = anchor.textContent;
        const box = anchor.getBoundingClientRect();
        document.body.append(popover);
        const left = Math.min(box.left, innerWidth - popover.offsetWidth - 8);
        const below = innerHeight - box.bottom > Math.min(popover.offsetHeight, box.top);
        popover.style.left = `${Math.max(8, left)}px`;
        popover.style[below ? 'top' : 'bottom'] = `${below ? box.bottom + 6 : innerHeight - box.top + 6}px`;
        popover.querySelector('.kl-current')?.scrollIntoView({ block: 'nearest' });
    }

    function crumbMount() {
        const toolbar = document.querySelector('header .MuiToolbar-root');
        return toolbar?.offsetParent || toolbar?.getClientRects().length ? toolbar : document.querySelector('.skinHeader .headerLeft');
    }

    async function drawCrumbs() {
        closePopover();
        const id = detailsId();
        const item = id ? await JE.helpers.getItemCached(id) : null;
        if (detailsId() !== id) return;
        if (!item || !['Movie', 'Series', 'Season', 'Episode'].includes(item.Type)) { crumbs?.remove(); return; }

        const seriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
        const link = (text, target) => el('a', { href: detailsHref(target), text });
        const press = (text, action) => {
            const button = el('button', { type: 'button', text });
            button.addEventListener('click', event => {
                event.stopPropagation();
                Promise.resolve(action(button)).catch(error => { if (error?.name !== 'AbortError') warn('Breadcrumb', error); });
            });
            return button;
        };
        const parts = [press(item.Type === 'Movie' ? 'Movies' : 'Shows', () => openLibrary(item))];
        if (item.Type === 'Movie') {
            parts.push(el('span', { text: item.Name }));
        } else if (item.Type === 'Series') {
            parts.push(el('span', { text: item.Name }), press('All Seasons', button => openSeasons(button, seriesId)));
        } else {
            const seasonId = item.Type === 'Season' ? item.Id : item.SeasonId;
            const season = item.Type === 'Season' ? item.Name : item.SeasonName || `Season ${item.ParentIndexNumber}`;
            parts.push(link(item.SeriesName || 'Show', seriesId), press(season, button => openSeasons(button, seriesId, seasonId)));
            if (item.Type === 'Episode') {
                const number = item.IndexNumber == null ? '' : `${item.ParentIndexNumber ?? 0}x${String(item.IndexNumber).padStart(2, '0')} - `;
                parts.push(el('span', { text: number + item.Name }));
            }
        }
        const mount = crumbMount();
        if (!mount) return;
        // KefinTweaks' names, because themes such as Jellyfish style the row, and the bar around it, by them.
        crumbs ??= el('div', { id: 'kefinTweaks-breadcrumbs-wrapper', class: 'kefinTweaks-breadcrumbs-wrapper' },
            el('nav', { class: 'kefinTweaks-breadcrumbs kl-crumbs', 'aria-label': 'Breadcrumbs' }));
        crumbs.firstElementChild.replaceChildren(...parts.flatMap((part, index) => (index ? [el('i', { text: '/' }), part] : [part])));
        if (crumbs.parentElement !== mount) mount.append(crumbs);
    }

    function installBreadcrumbs() {
        document.addEventListener('click', event => { if (popover && !popover.contains(event.target)) closePopover(); });
        document.addEventListener('keydown', event => { if (event.key === 'Escape') closePopover(); });
        JE.core.navigation.onNavigate(() => { closePopover(); if (!isDetails()) crumbs?.remove(); });
    }

    // ── Subtitle search: a row in the player's own subtitle menu ───────────────────────────────────────────────────
    let me = null;
    const currentUser = () => me ??= ApiClient.getCurrentUser().catch(error => { me = null; throw error; });
    const playingId = () => document.querySelector('#videoOsdPage:not(.hide) .btnUserRating')?.dataset.id;

    async function allowSubtitles() {
        if (!location.hash.startsWith('#/video')) return;
        const user = await currentUser();
        // Shows the subtitle button for videos that have none yet (see the styles).
        document.documentElement.classList.toggle('kl-subtitles', !!(user?.Policy?.IsAdministrator || user?.Policy?.EnableSubtitleManagement));
    }

    async function addSearchRow() {
        const user = await currentUser();
        if (!user?.Policy?.IsAdministrator && !user?.Policy?.EnableSubtitleManagement) return;
        const scroller = await JE.core.dom.waitForElement('.actionSheet.opened .actionSheetScroller', {
            timeout: 2000, quiet: true, predicate: each => !each.querySelector('.kl-search')
        });
        if (!scroller) return;
        const row = el('button', { type: 'button', class: 'listItem listItem-button actionSheetMenuItem emby-button kl-search' },
            icon('search', 'actionsheetMenuItemIcon listItemIcon listItemIcon-transparent'),
            el('div', { class: 'listItemBody actionsheetListItemBody' }, el('div', { class: 'listItemBodyText actionSheetItemText', text: 'Search Subtitles' })));
        // No data-id: the menu closes itself on the press and changes no track.
        row.addEventListener('click', () => { setTimeout(() => void searchSubtitles(user), 0); });
        scroller.prepend(row);
        // Jellyfin placed the menu for its own rows: up by the height of this one, and it ends where it did.
        const sheet = scroller.closest('.actionSheet');
        const top = parseFloat(sheet?.style.top);
        if (Number.isFinite(top)) sheet.style.top = `${Math.max(0, top - row.offsetHeight)}px`;
    }

    function openResults() {
        const list = el('div', { class: 'kl-results' }, el('p', { text: 'Searching...' }));
        const dialog = el('dialog', { class: 'kl-dialog' }, el('h2', { text: 'Subtitle Search Results' }), list);
        // The player's own keys (space, arrows) stay out of an open window.
        dialog.addEventListener('keydown', event => event.stopPropagation());
        dialog.addEventListener('click', event => { event.stopPropagation(); if (event.target === dialog) dialog.close(); });
        dialog.addEventListener('close', () => dialog.remove());
        document.body.append(dialog);
        dialog.showModal();
        return { dialog, list };
    }

    async function searchSubtitles(user) {
        const id = playingId();
        if (!id) { toast('Could not tell what is playing', true); return; }
        const language = user.Configuration?.SubtitleLanguagePreference || user.Configuration?.AudioLanguagePreference || 'eng';
        const { dialog, list } = openResults();
        try {
            const found = await jf(`/Items/${id}/RemoteSearch/Subtitles/${encodeURIComponent(language)}`,
                { skipCache: true, skipRetry: true, timeoutMs: 60000 });
            if (!found.length) { list.replaceChildren(el('p', { text: 'No subtitles found' })); return; }
            list.replaceChildren(...found.map(sub => {
                const facts = [
                    sub.IsHashMatch ? 'Perfect match' : 'Partial match', sub.Format,
                    sub.DownloadCount != null && `${sub.DownloadCount.toLocaleString()} downloads`, sub.FrameRate && `${sub.FrameRate} fps`
                ].filter(Boolean).join(' · ');
                return el('button', { type: 'button', onclick: () => { dialog.close(); void downloadSubtitle(id, sub.Id); } },
                    icon('file_download'), el('span', {}, el('b', { text: sub.Name }), el('small', { text: facts })));
            }));
        } catch (error) {
            warn('Subtitle search failed', error);
            list.replaceChildren(el('p', { text: 'Subtitle search failed' }));
        }
    }

    const wait = ms => new Promise(done => { setTimeout(done, ms); });
    async function subtitlesOf(id) {
        const item = await jf(`/Items/${id}?userId=${userId()}`, { skipCache: true });
        return (item.MediaStreams || []).filter(stream => stream.Type === 'Subtitle' && stream.IsExternal);
    }

    async function downloadSubtitle(id, subtitleId) {
        try {
            toast('Downloading subtitle...');
            const before = new Set((await subtitlesOf(id)).map(stream => stream.Path));
            await jf(`/Items/${id}/RemoteSearch/Subtitles/${encodeURIComponent(subtitleId)}`, { method: 'POST', timeoutMs: 60000 });
            for (let attempt = 0; attempt < 20; attempt++) {
                await wait(attempt ? 5000 : 1500);
                if (playingId() !== id) return; // Saved; the viewer has moved on.
                const added = (await subtitlesOf(id)).find(stream => !before.has(stream.Path));
                if (!added) continue;
                await playWith(id, added.Index);
                toast('Subtitle downloaded and activated');
                return;
            }
            toast('Subtitle downloaded, but Jellyfin has not listed it yet', true);
        } catch (error) {
            warn('Subtitle download failed', error);
            toast('Failed to download subtitle', true);
        }
    }

    /** The player learned its tracks when playback began, so it is started again where it was, with the new one. */
    async function playWith(id, index) {
        const sessions = await jf(`/Sessions?deviceId=${encodeURIComponent(ApiClient.deviceId())}`, { skipCache: true });
        const session = sessions.find(each => plainId(each.NowPlayingItem?.Id) === plainId(id));
        if (!session) throw new Error('No session is playing this item');
        const state = session.PlayState || {};
        const query = new URLSearchParams({
            playCommand: 'PlayNow', itemIds: id, startPositionTicks: String(state.PositionTicks || 0), subtitleStreamIndex: String(index)
        });
        if (state.AudioStreamIndex != null) query.set('audioStreamIndex', String(state.AudioStreamIndex));
        if (state.MediaSourceId) query.set('mediaSourceId', state.MediaSourceId);
        await jf(`/Sessions/${session.Id}/Playing?${query}`, { method: 'POST' });
    }

    function installSubtitles() {
        document.addEventListener('click', event => {
            if (event.target instanceof Element && event.target.closest('#videoOsdPage .btnSubtitles')) {
                addSearchRow().catch(error => warn('Subtitle menu', error));
            }
        }, true);
    }

    const CSS = `
.kl-watch.kl-watch[data-active="true"]{color:#22c55e!important}
.kl-watch[data-active="true"] .material-icons{font-variation-settings:"FILL" 1,"wght" 400,"GRAD" 0,"opsz" 48}
#slides-container .watchlist-button{width:50px;height:50px;padding:0;border:0;border-radius:50%;color:#000;cursor:pointer}
#slides-container .watchlist-button .material-icons{font-size:22px;vertical-align:middle}
.card:has(button[data-played="true"]) .kl-watch,
.mainDetailButtons:has(.playstatebutton-played) .kl-watch,
.mainDetailButtons:not(:has(.btnPlay:not(.hide))) .kl-watch{display:none!important}
.kl-remove{position:absolute!important;top:8px;right:8px;z-index:10;width:32px;height:32px;padding:0!important;display:flex;align-items:center;justify-content:center;border-radius:50%}
.kl-remove .material-icons{font-size:18px}
.loading-message{display:flex;flex-direction:column;align-items:center;justify-content:center;padding:2rem;text-align:center;color:#888;grid-column:1/-1}
.loading-spinner{width:32px;height:32px;border:3px solid #f3f3f3;border-top-color:#3498db;border-radius:50%;animation:kl-spin 1s linear infinite;margin-bottom:1rem}
@keyframes kl-spin{to{transform:rotate(360deg)}}
.sections.watchlist{min-height:1px}
.sections.watchlist .sectionTitleContainer{display:flex;align-items:center}
.kl-grid{opacity:0;transition:opacity .2s}.verticalSection:hover>.sectionTitleContainer .kl-grid,.kl-grid:focus{opacity:1}
[data-layout="List"] .kl-grid{display:none}
[data-layout="List"] .scrollSlider{transform:none!important}
.kl-modal{display:flex!important;flex-direction:column;max-height:90vh;outline:0;animation:scaleup 160ms ease-out}
.kl-modal .formDialogHeader{display:flex;justify-content:space-between;align-items:center;padding:1.25em 1.5em;border-bottom:1px solid rgba(255,255,255,.1);flex-shrink:0}
.kl-modal .formDialogHeader h2{margin:0;text-align:left}
.kl-modal-body{padding:1.25em 1.5em;overflow-y:auto;flex:1;min-height:0;overscroll-behavior:contain}
#sort-modal h2{margin:0 0 .5em}#sort-modal div+h2{margin-top:1em}
.kl-modal-footer{position:relative!important;display:flex;gap:10px;padding:1.25em 1.5em;border-top:1px solid rgba(255,255,255,.1);flex-shrink:0}
.kl-note{color:rgba(255,255,255,.7);font-size:14px;line-height:1.5}
.kl-label{display:block;font-weight:600;margin-bottom:6px}
.kl-area{width:100%;min-height:260px;margin:10px 0;padding:12px;background:rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.2);border-radius:4px;color:#fff;font-family:monospace;font-size:12px;resize:vertical;box-sizing:border-box}
.kl-input{width:100%;padding:10px;border-radius:4px;border:1px solid rgba(255,255,255,.2);background:#1c1c1c;color:#fff;font:inherit;box-sizing:border-box}
.kl-buttons{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0}
.kl-buttons [hidden]{display:none!important}
.kl-danger{margin-left:auto!important;background:rgba(255,0,0,.2)!important;color:#ff6b6b!important}
.kl-message{padding:10px;border-radius:4px;font-size:13px;white-space:pre-line;max-height:200px;overflow-y:auto;background:rgba(255,255,255,.05)}
.kl-message[data-state="good"]{background:rgba(76,175,80,.2);color:#4caf50}
.kl-message[data-state="bad"]{background:rgba(255,0,0,.2);color:#ff6b6b}
.kefinTweaks-breadcrumbs-wrapper{display:block;margin-left:-.5em;min-width:0}
.kl-crumbs{display:flex;align-items:center;padding:8px 12px;font-size:1.17em;white-space:nowrap;overflow:hidden;color:rgba(255,255,255,.8)}
/* Pinned under the icons rather than wrapped below them: Jellyfin Enhanced gives its icons the width the rest of the bar leaves. */
header>.MuiToolbar-root:has(>.kefinTweaks-breadcrumbs-wrapper){position:relative;padding-bottom:30px}
header>.MuiToolbar-root>.kefinTweaks-breadcrumbs-wrapper{position:absolute;left:0;right:0;bottom:2px;box-sizing:border-box;padding-inline:inherit}
.MuiToolbar-root .kl-crumbs{padding:0 12px 8px;font-size:1em}
.kl-crumbs a,.kl-crumbs button,.kl-crumbs span{background:none;border:0;padding:0;margin:0;font:inherit;color:inherit;text-decoration:none;opacity:.8;overflow:hidden;text-overflow:ellipsis}
.kl-crumbs a,.kl-crumbs button{cursor:pointer}
.kl-crumbs a:hover,.kl-crumbs button:hover{opacity:1;text-decoration:underline}
.kl-crumbs i{margin:0 8px;font-style:normal}
@media (max-width:767px){
/* The classic header is a single row with no space to spare on a phone. */
.headerLeft>.kefinTweaks-breadcrumbs-wrapper{display:none}
.MuiToolbar-root .kl-crumbs{padding-bottom:0}
.kl-crumbs a,.kl-crumbs button,.kl-crumbs span{padding:4px 0 8px}
.kl-crumbs button{flex:none;max-width:40%}
.kl-crumbs i{margin:0 6px;padding-bottom:4px}
}
.kl-popover{position:fixed;z-index:1500;max-height:300px;overflow-y:auto;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:rgba(24,24,24,.95);color:#fff}
.kl-popover a{display:block;padding:.6em 1.6em;color:inherit;text-decoration:none;white-space:nowrap}
.kl-popover a:hover,.kl-popover a:focus{background:rgba(255,255,255,.12)}
.kl-popover .kl-current{font-weight:700;box-shadow:inset 3px 0 #22c55e}
.kl-subtitles #videoOsdPage:not(.hide) .btnSubtitles.hide{display:inline-flex!important}
.kl-dialog{width:min(640px,92vw);max-height:80vh;padding:1em;border:1px solid rgba(255,255,255,.2);border-radius:8px;background:#1c1c1c;color:#fff}
.kl-dialog::backdrop{background:rgba(0,0,0,.6)}
.kl-dialog h2{margin:0 0 .6em}
.kl-results button{display:flex;gap:1em;align-items:center;width:100%;padding:.7em;border:0;border-radius:6px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.kl-results button:hover,.kl-results button:focus{background:rgba(255,255,255,.12)}
.kl-results b,.kl-results small{display:block;overflow-wrap:anywhere}
.kl-results small{opacity:.7;margin-top:.2em}`;

    // From KefinTweaks' watchlist.css.
    const TAB_CSS = `
.sections.watchlist{padding-top:20px;padding-bottom:20px}
.sections.watchlist .watchlist-tabs{display:flex;gap:8px;padding:0 16px;border-bottom:1px solid rgba(255,255,255,0.1);justify-content:center}
.sections.watchlist .watchlist-tabs button{background:transparent;border:none;color:rgba(255,255,255,0.7);padding:12px 16px;cursor:pointer;font-size:14px;font-weight:500;border-bottom:2px solid transparent;transition:all 0.2s ease;position:relative;border-radius:10px 10px 0 0;font-family:inherit}
.sections.watchlist .watchlist-tabs button:hover{color:rgba(200,200,200,0.9);color:rgba(200,200,200,0.9);background:rgba(255,255,255,0.05)}
.sections.watchlist .watchlist-tabs button.active{color:rgba(200,200,200,1);border-bottom-color:#ffffff;background:rgba(200,200,200,0.1);color:rgba(200,200,200,1);border-bottom-color:#ffffff;background:rgba(200,200,200,0.1)}
.sections.watchlist div[data-tab]:not(.watchlist-tabs){display:none;position:relative}
.sections.watchlist div[data-tab]:not(.watchlist-tabs).active{display:block}
.watchlist>div:not([data-tab="watchlist"])>div{max-width:1200px;margin:0 auto}
.progress-series{padding:0 16px}
.progress-card{background:rgba(255,255,255,0.05);border-radius:8px;margin-bottom:16px;overflow:hidden;transition:background-color 0.2s ease}
.progress-card:hover{background:rgba(255,255,255,0.08)}
.progress-card-completed{border-left:4px solid #4caf50;background:rgba(76,175,80,0.05)}
.progress-card-completed:hover{background:rgba(76,175,80,0.08)}
.progress-card-content{display:flex;padding:16px;gap:16px}
.progress-poster{flex-shrink:0;width:140px;height:200px;border-radius:6px;overflow:hidden;background:rgba(255,255,255,0.1)}
.progress-poster .poster-link{display:block;width:100%;height:100%;text-decoration:none;transition:opacity 0.2s ease}
.progress-poster .poster-link:hover{opacity:0.8}
.progress-poster img{width:100%;height:100%;object-fit:cover}
.progress-details{flex:1;display:flex;flex-direction:column;gap:12px}
.progress-header{display:flex;align-items:center;justify-content:space-between;gap:16px}
.progress-tab-header,.movie-history-header,.watchlist-header{border-bottom:1px solid rgba(255,255,255,0.1);display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 0 10px 10px;max-width:1200px;margin:0 auto}
.progress-title{font-size:24px;font-weight:600;color:#fff;margin:0;flex:1;display:flex;align-items:center;gap:12px}
.progress-title .title-link{color:#fff;text-decoration:none;transition:color 0.2s ease}
.progress-title .title-link:hover{color:#00a4dc;text-decoration:underline}
.completion-badge{background:#4caf50;color:#fff;font-size:12px;font-weight:500;padding:4px 8px;border-radius:12px;text-transform:uppercase;letter-spacing:0.5px}
.progress-navigation{display:flex;gap:8px;align-items:center}
.nav-button{background:transparent;border:none;color:rgba(255,255,255,0.6);cursor:pointer;padding:8px;border-radius:4px;transition:all 0.2s ease;display:flex;align-items:center;justify-content:center}
.nav-button:hover{color:rgba(255,255,255,0.9);background:rgba(255,255,255,0.1)}
.nav-button .material-icons{font-size:20px}
.progress-percentage{font-size:24px;font-weight:600;color:#00a4dc;min-width:60px;text-align:right}
.progress-bar-container{margin:8px 0}
.progress-series .progress-bar{width:100%;height:8px;background:rgba(255,255,255,0.2);border-radius:4px;overflow:hidden}
.progress-bar-fill{height:100%;background:linear-gradient(90deg,#00a4dc 0%,#0078d4 100%);border-radius:4px;transition:width 0.3s ease}
.progress-bar-completed .progress-bar-fill{background:linear-gradient(90deg,#4caf50 0%,#2e7d32 100%)}
.progress-stats{color:rgba(255,255,255,0.9);font-size:14px;line-height:1.5;display:flex;align-items:center;gap:8px}
.progress-header-stats-container,.movie-history-stats-container,.watchlist-header-stats-container{display:flex;gap:10px}
.progress-header-stats,.watchlist-header-stats,.movie-history-stats{font-size:14px;color:rgba(255,255,255,0.7);background:rgba(255,255,255,0.1);padding:12px;border-radius:16px;border:1px solid rgba(255,255,255,0.15);display:flex;align-items:center}
.watchlist-header-right{display:flex;align-items:center;gap:10px}
.layout-toggle-btn{background:transparent;border:none;color:rgba(255,255,255,0.7);cursor:pointer;padding:8px;border-radius:4px;transition:all 0.2s ease;display:flex;align-items:center;justify-content:center}
.layout-toggle-btn:hover{color:rgba(255,255,255,0.9);background:rgba(255,255,255,0.1)}
.layout-toggle-btn .material-icons{font-size:20px}
.progress-stats-separator{color:rgba(255,255,255,0.5);font-weight:300}
.progress-stats strong{color:#fff;font-weight:600}
.progress-last-watched{color:rgba(255,255,255,0.7);font-size:14px;line-height:1.4}
.progress-last-watched strong{color:rgba(255,255,255,0.9);font-weight:500}
.progress-actions{display:flex;gap:16px;margin-top:8px}
.action-link{background:none;border:none;color:#00a4dc;cursor:pointer;font-size:14px;font-weight:500;padding:0;text-decoration:none;transition:color 0.2s ease}
.action-link:hover{color:#0078d4;text-decoration:underline}
.watchlist-empty-message,.progress-empty-message,.movie-history-empty-message{text-align:center;padding:60px 20px;color:rgba(255,255,255,0.7)}
.empty-message-icon{margin-bottom:20px;opacity:0.6}
.empty-message-icon .material-icons{font-size:64px;color:rgba(255,255,255,0.4)}
.empty-message-title{color:#fff;font-size:20px;font-weight:500;margin:0 0 12px 0}
.empty-message-subtitle{margin:0;font-size:16px;line-height:1.5;color:rgba(255,255,255,0.6)}
.pagination{display:flex;justify-content:space-between;align-items:center;padding:20px 16px;margin-top:20px;border-top:1px solid rgba(255,255,255,0.1);grid-column:1 / -1}
.pagination-top{margin-top:0;margin-bottom:10px;padding-top:0;border-top:none;border-bottom:1px solid rgba(255,255,255,0.1)}
.pagination-bottom{margin-top:10px;margin-bottom:0}
.pagination-info{color:rgba(255,255,255,0.7);font-size:14px;font-weight:500}
.pagination-controls{display:flex;align-items:center;gap:8px}
.pagination-btn{background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:rgba(255,255,255,0.8);padding:8px 12px;border-radius:4px;cursor:pointer;font-size:14px;font-weight:500;transition:all 0.2s ease;display:flex;align-items:center;justify-content:center;min-width:40px;height:40px}
.pagination-btn:hover:not(.disabled){background:rgba(255,255,255,0.2);color:#fff;border-color:rgba(255,255,255,0.3)}
.pagination-btn.active{background:#00a4dc;color:#fff;border-color:#00a4dc}
.pagination-btn.disabled{opacity:0.5;cursor:not-allowed}
.pagination-pages{display:flex;align-items:center;gap:4px;margin:0 8px}
.pagination-ellipsis{color:rgba(255,255,255,0.5);padding:0 8px;font-size:14px}
.pagination-btn .material-icons{font-size:18px}
@media (max-width: 768px){.progress-card-content{flex-direction:column;gap:12px}.progress-poster{width:250px;height:46.25px;align-self:center;max-width:95%}.progress-poster img{object-fit:contain}.progress-tab-header{align-items:center;display:flex;flex-direction:column;padding:20px}.progress-header{flex-direction:column;align-items:flex-start;gap:8px}.progress-title{font-size:20px}.progress-percentage{font-size:20px;text-align:left}.progress-navigation{align-self:flex-end}.progress-pagination{flex-direction:column;gap:16px;text-align:center}.pagination-controls{flex-wrap:wrap;justify-content:center}.pagination-pages{margin:0 4px}.pagination-pages>*:not(.pagination-btn.active){display:none}.tab-header{display:flex;flex-direction:column;padding:10px}.progress-header-stats-container,.movie-history-stats-container,.watchlist-header-stats-container{flex-wrap:wrap;justify-content:center}.tab-header h2{padding:0;margin:0}}
.progress-stats-container{margin:20px auto !important;padding:0 20px}
.progress-stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:15px;margin-bottom:20px}
.stat-card{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);border-radius:12px;padding:20px;display:flex;align-items:center;gap:15px;transition:all 0.3s ease;backdrop-filter:blur(10px)}
.stat-card:hover{background:rgba(255,255,255,0.12);border-color:rgba(255,255,255,0.25);transform:translateY(-2px)}
.stat-icon{display:flex;align-items:center;justify-content:center;width:50px;height:50px;background:rgba(255,255,255,0.1);border-radius:50%;flex-shrink:0}
.stat-icon .material-icons{font-size:24px;color:rgba(255,255,255,0.8)}
.stat-content{flex:1;min-width:0}
.stat-value{font-size:28px;font-weight:700;color:#fff;line-height:1;margin-bottom:4px}
.stat-label{font-size:14px;color:rgba(255,255,255,0.7);font-weight:500;text-transform:uppercase;letter-spacing:0.5px}
.top-shows-container{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:20px;backdrop-filter:blur(10px)}
.top-shows-header{display:flex;align-items:center;gap:8px;margin-bottom:15px;font-size:16px;font-weight:600;color:#fff}
.top-shows-header .material-icons{font-size:20px;color:rgba(100,181,246,0.95)}
.top-shows-list{display:flex;flex-direction:column;gap:10px}
.top-show-item{display:flex;align-items:center;justify-content:space-between;padding:12px 15px;background:rgba(255,255,255,0.05);border-radius:8px;border:1px solid rgba(255,255,255,0.08);transition:all 0.2s ease}
.top-show-item:hover{background:rgba(255,255,255,0.08);border-color:rgba(255,255,255,0.15)}
.top-show-item.rank-1{background:linear-gradient(135deg,rgba(255,215,0,0.18),rgba(255,215,0,0.05));border-color:rgba(255,215,0,0.4)}
.top-show-item.rank-1 .show-rank{color:#ffd700;font-weight:700}
.top-show-item.rank-2{background:linear-gradient(135deg,rgba(192,192,192,0.18),rgba(192,192,192,0.05));border-color:rgba(192,192,192,0.4)}
.top-show-item.rank-2 .show-rank{color:#c0c0c0;font-weight:700}
.top-show-item.rank-3{background:linear-gradient(135deg,rgba(205,127,50,0.2),rgba(205,127,50,0.06));border-color:rgba(205,127,50,0.45)}
.top-show-item.rank-3 .show-rank{color:#cd7f32;font-weight:700}
.top-show-name{flex:1;font-size:14px;font-weight:500;color:#fff;margin-right:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top-show-episodes{font-size:12px;color:rgba(255,255,255,0.6);font-weight:500;background:rgba(255,255,255,0.1);padding:4px 8px;border-radius:12px;white-space:nowrap}
.show-rank{font-size:16px;font-weight:600;color:rgba(255,255,255,0.8);margin-right:12px;min-width:20px;text-align:center}
@media (max-width: 768px){.progress-stats-grid{grid-template-columns:1fr;gap:12px}.stat-card{padding:15px;gap:12px}.stat-icon{width:40px;height:40px}.stat-icon .material-icons{font-size:20px}.stat-value{font-size:24px}.stat-label{font-size:12px}.top-shows-container{padding:15px}.top-show-item{padding:10px 12px}.top-show-name{font-size:13px}.top-show-episodes{font-size:11px;padding:3px 6px}}
.movie-history-container{padding:0 20px;margin-bottom:0 auto;max-width:1200px}
.paginated-container{padding:0 20px;margin:0 auto;max-width:1200px}
.pagination-top{margin-bottom:20px}
.pagination-bottom{margin-top:20px}
.pagination-controls>button:first-child,.pagination-controls>button:last-child{display:none}
.movie-history-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px;margin-bottom:30px}
.movie-card{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);border-radius:12px;overflow:hidden;transition:all 0.3s ease;backdrop-filter:blur(10px);position:relative;display:grid;grid-template-rows:auto 1fr}
.movie-card:hover{background:rgba(255,255,255,0.12);border-color:rgba(255,255,255,0.25);transform:translateY(-4px);box-shadow:0 8px 25px rgba(0,0,0,0.3)}
.movie-poster{position:relative;width:100%;aspect-ratio:16 / 9;overflow:hidden;transition:transform 0.3s ease}
.movie-poster img{width:100%;height:100%;object-fit:cover}
.movie-poster-placeholder{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,0.1);color:rgba(255,255,255,0.6)}
.movie-poster-placeholder .material-icons{font-size:48px}
.movie-card:hover .movie-poster{transform:scale(1.05)}
.movie-poster-overlay{position:absolute;top:0;left:0;right:0;bottom:0;background:linear-gradient(to bottom,transparent 0%,rgba(0,0,0,0.7) 100%);display:flex;align-items:flex-end;justify-content:space-between;padding:15px}
.movie-watched-badge{background:rgba(76,175,80,0.9);color:white;padding:4px 8px;border-radius:12px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;display:flex;align-items:center;gap:4px}
.movie-watched-badge .material-icons{font-size:14px}
.movie-poster-overlay .cardOverlayButton{position:absolute;top:15px;right:15px;width:40px;height:40px;border-radius:50%;background:rgba(0,0,0,0.6);border:1px solid rgba(255,255,255,0.3);color:rgba(255,255,255,0.8);display:flex;align-items:center;justify-content:center;transition:all 0.3s ease;backdrop-filter:blur(10px);z-index:10}
.movie-poster-overlay .cardOverlayButton:hover{background:rgba(0,0,0,0.8);border-color:rgba(255,255,255,0.5);color:#fff;transform:scale(1.1)}
.movie-poster-overlay .cardOverlayButton.favorited{background:rgba(0,0,0,0.6);border:1px solid rgba(255,255,255,0.3);color:#ff0000}
.movie-poster-overlay .cardOverlayButton.favorited:hover{background:rgba(0,0,0,0.9);transform:scale(1.1)}
.movie-poster-overlay .cardOverlayButton .material-icons{font-size:20px}
.movie-poster-overlay:hover .cardOverlayButton,.cardOverlayButton.favorited{opacity:1}
.movie-details{padding:20px;display:grid;grid-template-rows:auto auto auto 1fr}
.movie-details a:not(:hover){text-decoration:none}
.movie-title{font-size:18px;font-weight:600;color:#fff;margin:0 0 8px 0;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;justify-self:start}
.movie-meta{display:flex;gap:6px;margin-bottom:12px}
.movie-year{font-size:14px;color:rgba(255,255,255,0.7);font-weight:500}
.movie-runtime{font-size:13px;color:rgba(255,255,255,0.6);display:flex;align-items:center;gap:4px}
.movie-runtime .material-icons{font-size:14px}
.movie-watched-date{font-size:12px;color:rgba(255,255,255,0.5);font-style:italic;margin-top:auto}
.movie-actions{display:flex;gap:8px;margin-top:15px;align-self:end;justify-content:center}
.movie-action-btn{background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:#fff;padding:8px 12px;border-radius:6px;font-size:12px;font-weight:500;text-decoration:none;text-align:center;transition:all 0.2s ease;display:flex;align-items:center;justify-content:center;gap:4px;cursor:pointer}
.movie-action-btn:hover{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.4);text-decoration:none;color:#fff}
.movie-action-btn .material-icons{font-size:14px}
.movie-action-btn.favorited{background:rgba(255,193,7,0.2);border-color:rgba(255,193,7,0.4);color:#ffc107}
.movie-action-btn.favorited:hover{background:rgba(255,193,7,0.3);border-color:rgba(255,193,7,0.6);color:#ffc107}
@media (max-width: 768px){.movie-history-grid{grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:15px}.movie-poster{aspect-ratio:16 / 9}.movie-details{padding:15px}.movie-title{font-size:16px}.movie-poster-overlay .cardOverlayButton{width:36px;height:36px;top:12px;right:12px}.movie-poster-overlay .cardOverlayButton .material-icons{font-size:18px}}
.search-container{margin:20px auto !important;padding:0 20px;justify-self:center}
.search-input-wrapper{position:relative;max-width:400px;margin:0 auto}
.search-input-wrapper .search-icon{position:absolute;top:50%;transform:translateY(-50%) translateX(50%);color:rgba(255,255,255,0.6);font-size:20px;pointer-events:none}
.search-input{width:calc(100% - 80px);height:40px;padding:0 40px 0 40px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:20px;color:#fff;font-size:14px;outline:none;transition:all 0.3s ease}
.search-input::placeholder{color:rgba(255,255,255,0.5)}
.search-input:focus{background:rgba(255,255,255,0.15);border-color:rgba(255,255,255,0.4);box-shadow:0 0 0 2px rgba(255,255,255,0.1)}
.search-clear-btn{position:absolute;right:-32px;top:50%;transform:translateY(-50%);background:none;border:none;color:rgba(255,255,255,0.6);cursor:pointer;padding:4px;border-radius:50%;transition:all 0.2s ease;display:flex;align-items:center;justify-content:center}
.search-clear-btn:hover{background:rgba(255,255,255,0.1);color:rgba(255,255,255,0.8)}
.search-clear-btn .material-icons{font-size:18px}
.unwatched-episodes-container{margin-top:15px;padding:15px;background:rgba(255,255,255,0.05);border-radius:8px;border:1px solid rgba(255,255,255,0.1);animation:slideDown 0.3s ease-out}
@keyframes slideDown{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:translateY(0)}}
.unwatched-episodes-list{max-height:300px;overflow-y:auto;overflow-x:hidden}
.unwatched-episode-item{display:flex;align-items:center;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,0.1);transition:background-color 0.2s ease,opacity 0.3s ease}
.unwatched-episode-item:last-child{border-bottom:none}
.unwatched-episode-item:hover{background:rgba(255,255,255,0.05);border-radius:4px}
.episode-image{flex-shrink:0;margin-right:12px;max-width:60px}
.episode-image img{width:60px;height:40px;object-fit:cover;border-radius:4px}
.episode-placeholder{width:60px;height:40px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:4px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:rgba(255,255,255,0.6)}
.episode-placeholder .material-icons{font-size:20px;margin-bottom:2px}
.episode-placeholder .episode-number{font-size:10px;font-weight:500;color:rgba(255,255,255,0.8)}
.episode-details{flex:1;min-width:0}
.sort-button{display:flex;align-items:center;gap:6px;padding:8px 12px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:white;cursor:pointer;transition:all 0.2s ease;font-size:14px;margin-left:8px}
.sort-button:hover{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.4)}
.sort-button .material-icons{font-size:18px}
.sort-button .sort-label{font-weight:500}
.episode-watched-toggle{background:none;border:2px solid rgba(255,255,255,0.3);border-radius:50%;width:32px;height:32px;display:flex;align-items:center;justify-content:center;cursor:pointer;margin-right:12px;transition:all 0.2s ease;flex-shrink:0}
.episode-watched-toggle:hover{border-color:rgba(255,255,255,0.6);background:rgba(255,255,255,0.1);transform:scale(1.05)}
.episode-watched-toggle:active{transform:scale(0.95)}
.episode-watched-toggle .material-icons{font-size:18px;color:rgba(255,255,255,0.7);transition:color 0.2s ease}
.episode-watched-toggle:hover .material-icons{color:rgba(255,255,255,0.9)}
.episode-title{margin-bottom:4px}
.episode-link{color:#fff;text-decoration:none;font-weight:500;font-size:14px;transition:color 0.2s ease}
.episode-link:hover{color:#4fc3f7;text-decoration:underline}
.episode-date{color:rgba(255,255,255,0.6);font-size:12px}
.unwatched-loading,.unwatched-empty,.unwatched-error{text-align:center;padding:20px;color:rgba(255,255,255,0.7);font-style:italic}
.unwatched-error{color:#ff6b6b}
div[data-tab="statistics"]>*{display:none}
div[data-tab="statistics"][data-ready="true"]>*:not(.loading-container){display:block}
div[data-tab="statistics"][data-ready="false"]>.loading-container{display:block}
.stats-activity-section{margin-top:24px;padding-bottom:32px}
.stats-charts-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-bottom:20px}
.stats-chart-card{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:16px 18px 12px;backdrop-filter:blur(10px);min-height:260px;display:flex;flex-direction:column}
.stats-chart-card.stats-chart-wide{grid-column:1 / -1;min-height:300px}
.stats-chart-title{font-size:15px;font-weight:600;color:#fff;margin-bottom:2px}
.stats-chart-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px;flex-wrap:wrap}
.stats-chart-header .stats-chart-subtitle{margin-bottom:0}
.stats-range-chips{display:flex;flex-wrap:wrap;gap:6px}
.stats-range-chip{appearance:none;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:rgba(255,255,255,0.75);border-radius:999px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;line-height:1.2}
.stats-range-chip:hover{background:rgba(255,255,255,0.1);color:#fff}
.stats-range-chip.is-active{background:rgba(100,181,246,0.25);border-color:rgba(100,181,246,0.65);color:#fff}
.stats-chart-subtitle{font-size:12px;color:rgba(255,255,255,0.55);margin-bottom:10px}
.stats-chart-canvas-wrap{position:relative;flex:1;min-height:200px;width:100%}
.stats-lists-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.stats-list-card{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:16px 18px;backdrop-filter:blur(10px);min-height:180px}
.stats-list-header{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;color:#fff;margin-bottom:12px}
.stats-list-header .material-icons{font-size:20px;color:rgba(100,181,246,0.95)}
.stats-list-body{display:flex;flex-direction:column;gap:10px}
.stats-list-item{padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.08)}
.stats-list-item:last-child{border-bottom:none}
.stats-list-item-title{font-size:14px;font-weight:600;color:#fff;display:block}
.stats-list-item-meta{font-size:12px;color:rgba(255,255,255,0.6);margin-top:2px;display:block}
.stats-list-item-sub{font-size:12px;color:rgba(255,255,255,0.45);margin-top:4px;line-height:1.35}
.stats-list-empty{font-size:13px;color:rgba(255,255,255,0.5);font-style:italic;padding:8px 0}
.stats-expandable-header{display:flex;align-items:flex-start;gap:8px;width:100%;background:transparent;border:none;padding:0;margin:0;text-align:left;cursor:pointer;color:inherit;font:inherit}
.stats-expandable-header:hover .stats-list-item-title{color:rgba(100,181,246,0.95)}
.stats-expand-icon{font-size:20px !important;color:rgba(255,255,255,0.55);transition:transform 0.15s ease;margin-top:1px}
.stats-expandable.is-open .stats-expand-icon{transform:rotate(180deg)}
.stats-expandable-text{flex:1;min-width:0}
.stats-expandable-body{display:none;margin-top:10px;padding:10px 0 4px 28px}
.stats-expandable.is-open .stats-expandable-body{display:block}
.stats-detail-table{width:100%;border-collapse:collapse;font-size:12px}
.stats-detail-table th,.stats-detail-table td{padding:6px 8px;text-align:left;border-bottom:1px solid rgba(255,255,255,0.08);vertical-align:top}
.stats-detail-table th{color:rgba(255,255,255,0.55);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:0.04em}
.stats-detail-table td{color:rgba(255,255,255,0.85)}
.stats-detail-table td:last-child{white-space:nowrap;color:rgba(255,255,255,0.55);width:1%}
.stats-streak-list{display:flex;flex-direction:column;gap:8px}
.stats-detail-card{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:8px 10px}
.stats-detail-card-name{font-size:12px;font-weight:600;color:#fff;line-height:1.3}
.stats-detail-card-meta{font-size:11px;color:rgba(255,255,255,0.55);margin-top:4px}
.stats-binge-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px}
.stats-binge-item,.stats-favorite-item{display:flex;align-items:flex-start;gap:8px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:8px 10px;min-width:0}
.stats-favorite-item{background:transparent;border:none;border-radius:0;padding:8px 0}
.stats-media-icon{font-size:18px !important;color:rgba(100,181,246,0.9);flex-shrink:0;margin-top:1px}
.stats-binge-item-body,.stats-favorite-item-body{flex:1;min-width:0}
.stats-binge-item-name{font-size:12px;font-weight:600;color:#fff;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.stats-binge-item-meta{font-size:11px;color:rgba(255,255,255,0.55);margin-top:4px}
@media (max-width: 899px){.stats-charts-grid,.stats-lists-grid{grid-template-columns:1fr}.stats-chart-card.stats-chart-wide{grid-column:auto}.stats-expandable-body{padding-left:0}}
div[data-tab="watchlist"] .loading-message{padding-top:85px}
.progress-series .progress-bar{display:grid;grid-template-columns:repeat(auto-fit,minmax(1px,1fr));background:rgba(255,255,255,0.1);border-radius:4px;padding:1px}
.progress-chunk:first-child{border-radius:2px 0 0 2px}
.progress-chunk:last-child{border-radius:0 2px 2px 0}
.progress-chunk{height:8px;transition:all 0.2s ease;position:relative}
.progress-chunk.watched{background:#00a4dc}
.progress-chunk.unwatched{background:rgba(255,255,255,0.1);cursor:pointer}
.progress-chunk.unwatched:hover{background:rgba(255,255,255,0.3);transform:scaleY(1.5);z-index:1;position:relative}
.progress-chunk.watched:hover{background:#0078d4;transform:scaleY(1.2);z-index:1;position:relative}
.progress-bar-completed .progress-chunk.watched{background:#4caf50}
.progress-bar-completed .progress-chunk.watched:hover{background:#2e7d32}
@media (max-width: 768px){.progress-chunk{height:6px}}
.show-all-btn{display:flex;align-items:center;gap:4px;padding:6px 12px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:white;font-size:12px;font-weight:500;cursor:pointer;transition:all 0.2s ease;margin-left:auto}
.show-all-btn:hover{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.3)}
.show-all-btn .material-icons{font-size:18px;color:rgba(100,181,246,0.95)}
.top-shows-header{display:flex;align-items:center;gap:8px;margin-bottom:12px}
.all-shows-modal-content{max-width:600px;max-height:80vh;overflow:hidden;display:flex;flex-direction:column}
.all-shows-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1)}
.close-btn{background:none;border:none;color:white;cursor:pointer;padding:4px;border-radius:4px;transition:background-color 0.2s ease}
.close-btn:hover{background:rgba(255,255,255,0.1)}
.close-btn .material-icons{font-size:20px}
.all-shows-list{max-height:60vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding-right:5px}
.all-show-item{display:flex;align-items:center;gap:12px;padding:12px;background:rgba(255,255,255,0.05);border-radius:6px;border:1px solid rgba(255,255,255,0.1);transition:background-color 0.2s ease}
.all-show-item:hover{background:rgba(255,255,255,0.1)}
.show-rank{font-weight:600;font-size:14px;color:#00a4dc;min-width:24px;text-align:center}
.show-info{flex:1;min-width:0}
.show-name{font-weight:500;font-size:14px;color:white;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.show-episodes{font-size:12px;color:rgba(255,255,255,0.7)}
.no-shows-message{text-align:center;color:rgba(255,255,255,0.7);font-style:italic;padding:40px 20px}
.episode-confirmation-content{max-width:400px;min-width:350px}
.confirmation-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1)}
.confirmation-header h3{margin:0;color:white;font-size:18px;font-weight:600}
.confirmation-body{margin-bottom:24px}
.episode-info{background:rgba(255,255,255,0.05);border-radius:6px;padding:12px;margin-bottom:16px;border:1px solid rgba(255,255,255,0.1)}
.episode-title{font-weight:500;font-size:14px;color:white;margin-bottom:4px}
.episode-details{font-size:12px;color:rgba(255,255,255,0.7)}
.confirmation-message{color:rgba(255,255,255,0.9);font-size:14px;line-height:1.4}
.confirmation-actions{display:flex;gap:12px;justify-content:flex-end;flex-wrap:wrap}
.confirm-btn,.cancel-btn{display:flex;align-items:center;gap:6px;padding:10px 16px;border-radius:4px;border:none;font-size:14px;font-weight:500;cursor:pointer;transition:all 0.2s ease}
.confirm-btn{background:#4caf50;color:white}
.confirm-btn:hover{background:#45a049;transform:translateY(-1px)}
.cancel-btn{background:rgba(255,255,255,0.1);color:white;border:1px solid rgba(255,255,255,0.2)}
.cancel-btn:hover{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.3)}
.confirm-btn .material-icons,.cancel-btn .material-icons{font-size:18px}
.view-episode-btn{display:flex;align-items:center;gap:6px;padding:10px 16px;border-radius:4px;border:none;font-size:14px;font-weight:500;cursor:pointer;transition:all 0.2s ease;background:rgba(0,164,220,0.1);color:#00a4dc;border:1px solid rgba(0,164,220,0.3)}
.view-episode-btn:hover{background:rgba(0,164,220,0.2);border-color:rgba(0,164,220,0.5);color:#00a4dc;transform:translateY(-1px)}
.view-episode-btn .material-icons{font-size:18px}
.series-info{background:rgba(255,255,255,0.05);border-radius:6px;padding:12px;margin-bottom:16px;border:1px solid rgba(255,255,255,0.1)}
.series-title{font-weight:500;font-size:14px;color:white;margin-bottom:4px}
.series-details{font-size:12px;color:rgba(255,255,255,0.7)}
.episode-count-info .episode-count{font-weight:600;font-size:16px;color:#ffc107}
.episode-count-info{background:rgba(255,193,7,0.1);border:1px solid rgba(255,193,7,0.3);border-radius:6px;padding:12px;margin-bottom:16px;text-align:center;display:flex;gap:10px;justify-content:center;color:rgba(255,255,255,0.9);font-size:14px}
@media (max-width: 768px){.all-shows-modal-content{max-width:calc(100vw - 40px);max-height:90vh}.show-all-btn{padding:4px 8px;font-size:11px}.show-all-btn .material-icons{font-size:14px}.episode-confirmation-content{max-width:calc(100vw - 40px);min-width:auto}.confirmation-actions{flex-direction:column}.confirm-btn,.cancel-btn{width:100%;justify-content:center}}
.mdl-radio{box-sizing:border-box;display:inline-block;line-height:24px;margin:0;position:relative}
.radio-label-block{-webkit-align-items:center;align-items:center;display:-webkit-flex;display:flex;margin-bottom:0.5em;margin-top:0.5em}
.mdl-radio__button{-webkit-appearance:none;appearance:none;border:none;height:1px;line-height:24px;margin:0;opacity:0;padding:0;position:absolute;width:1px}
.mdl-radio__circles{border-radius:50%;cursor:pointer;height:1.08em;position:relative;width:1.08em}
[dir="ltr"] .mdl-radio__circles{margin-right:0.54em}
[dir="rtl"] .mdl-radio__circles{margin-left:0.54em}
.mdl-radio__circles svg{height:100%;overflow:visible;position:absolute;top:0;width:100%;z-index:1}
[dir="ltr"] .mdl-radio__circles svg{left:0}
[dir="rtl"] .mdl-radio__circles svg{right:0}
.mdl-radio__button:disabled + .mdl-radio__circles{cursor:auto}
.mdl-radio__button:disabled + .mdl-radio__circles .mdl-radio__outer-circle{color:rgba(0,0,0,0.26)}
.mdl-radio.show-focus .mdl-radio__button:focus + .mdl-radio__circles .mdl-radio__outer-circle{color:#00a4dc}
.mdl-radio__inner-circle{-webkit-transform:scale(0);transform:scale(0);-webkit-transform-origin:50% 50%;transform-origin:50% 50%;transition-duration:0.2s;transition-property:-webkit-transform;transition-property:transform;transition-property:transform,-webkit-transform}
.mdl-radio__button:checked + .mdl-radio__circles .mdl-radio__inner-circle{-webkit-transform:scale(1);transform:scale(1)}
.mdl-radio__button:disabled + .mdl-radio__circles .mdl-radio__inner-circle{color:rgba(0,0,0,0.26)}
.mdl-radio.show-focus .mdl-radio__button:focus + .mdl-radio__circles .mdl-radio__inner-circle{color:#00a4dc}
.mdl-radio__focus-circle{background:#00a4dc;border-radius:50%;box-sizing:border-box;height:100%;left:0;margin:0;opacity:0.26;position:absolute;top:0;-webkit-transform:scale(0);transform:scale(0);transition-duration:0.2s;transition-property:-webkit-transform;transition-property:transform;transition-property:transform,-webkit-transform;width:100%}
.mdl-radio.show-focus .mdl-radio__button:focus + .mdl-radio__circles .mdl-radio__focus-circle{-webkit-transform:scale(1.75);transform:scale(1.75)}
.mdl-radio__label{cursor:pointer}
.mdl-radio__button:disabled + .mdl-radio__label{color:rgba(0,0,0,0.26);cursor:auto}
.import-export-modal-content{min-width:500px;max-width:800px}
.import-export-tabs{display:flex;gap:8px;margin-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.1)}
.import-export-tab{flex:1;padding:12px;background:transparent;border:none;border-bottom:2px solid transparent;color:rgba(255,255,255,0.7);cursor:pointer;font-size:14px;font-weight:500;transition:all 0.2s ease}
.import-export-tab:hover{color:rgba(255,255,255,0.9);background:rgba(255,255,255,0.05)}
.import-export-tab.active{color:#fff;border-bottom-color:#00a4dc}
.import-export-tab-content{min-height:400px}
@media (max-width: 768px){.import-export-modal-content{min-width:calc(100vw - 40px);max-width:calc(100vw - 40px)}.import-export-tab-content{min-height:300px}}
[data-layout="List"] .cardScalable{display:none}
[data-layout="List"] .itemsContainer{display:flex;flex-direction:column}
[data-layout="List"] .verticalSection.emby-scroller-container{max-width:1200px;margin:0 auto}
[data-layout="List"] .cardBox{display:flex;width:100%}
[data-layout="List"] .card{width:100% !important;cursor:initial}
[data-layout="List"] .cardText-first{flex:1;text-align:left !important}
[data-layout="List"] .cardText-secondary{font-size:100%;padding-top:0.24em}
.import-export-tab-content{display:flex;flex-direction:column;gap:10px}`;

    function start() {
        JE = window.JellyfinEnhanced;
        jf = JE.core.api.jf;
        document.head.append(el('style', { id: 'kefin-lite-styles', text: CSS + TAB_CSS }));

        if (FEATURES.watchlist || FEATURES.removeContinue) installCards();
        if (FEATURES.watchlist) {
            installTab();
            installMediaBar();
            installMessages();
            void loadListed();
        }
        if (FEATURES.breadcrumbs) installBreadcrumbs();
        if (FEATURES.subtitleSearch) installSubtitles();

        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !modals.length) return;
            event.stopImmediatePropagation();
            modals.at(-1).close();
        }, true);

        const shown = () => {
            closeModals();
            const jobs = [];
            if (FEATURES.watchlist) jobs.push(dressDetails());
            if (FEATURES.breadcrumbs) jobs.push(drawCrumbs());
            if (FEATURES.subtitleSearch) jobs.push(allowSubtitles());
            Promise.all(jobs).catch(error => { if (error?.name !== 'AbortError') warn('Page', error); });
        };
        JE.core.navigation.onViewPage(shown, { fetchItem: false, immediate: true });

        JE.session?.onUserChange('kefin-lite', () => {
            listed.clear();
            listReady = null;
            me = null;
            played = null;
            drawn = {};
            listItems = [];
            paging = freshPaging();
            view = 'watchlist';
            closeModals();
            charts.destroy();
            panel?.replaceChildren();
            crumbs?.remove();
            document.documentElement.classList.remove('kl-subtitles');
            if (FEATURES.watchlist && userId()) void loadListed();
        });
        window.KefinLite = { features: FEATURES, reload: () => { listReady = null; return loadListed(); } };
        debug('started', FEATURES);
    }

    const ready = () => {
        const je = window.JellyfinEnhanced;
        return !!(window.ApiClient?.getCurrentUserId?.() && je?.helpers?.getItemCached && je.nativeTabs
            && je.core?.api?.jf && je.core.navigation && je.core.dom && je.core.ui?.toast);
    };
    // Sign-in has no event of its own, and Jellyfin Enhanced comes after it.
    const timer = setInterval(() => {
        if (!ready()) return;
        clearInterval(timer);
        start();
    }, 250);
})();
