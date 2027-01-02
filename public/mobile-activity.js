(() => {
    const section = document.getElementById('mobile-activity');
    if (!section || section.dataset.latest !== 'true' || !section.dataset.scope) return;
    const mobile = window.matchMedia('(max-width:760px)');
    const panel = document.getElementById('mobile-activity-panel');
    const count = document.getElementById('mobile-activity-new-count');
    const rows = [...section.querySelectorAll('[data-activity-token]')];
    if (!rows.length) return;
    const key = 'vs-mobile-activity-v1:' + section.dataset.scope;
    const valid = token => /^\d{1,13}-[0-9a-f]{24}$/.test(token || '');
    const compare = (a, b) => {
        const [at, ai] = a.split('-'), [bt, bi] = b.split('-');
        return Number(at) - Number(bt) || ai.localeCompare(bi);
    };
    const latest = rows[0].dataset.activityToken;
    if (!valid(latest)) return;
    let initialized = false, recorded = false;
    function initialize() {
        if (!mobile.matches || initialized) return;
        initialized = true;
        try {
            const seen = localStorage.getItem(key);
            if (!valid(seen)) return; // First visit: establish a baseline, not false alerts.
            let n = 0;
            for (const row of rows) {
                const value = row.dataset.activityToken;
                const isNew = valid(value) && compare(value, seen) > 0;
                if (isNew) {
                    row.querySelector('.mobile-activity-new').hidden = false;
                    n++;
                }
            }
            if (n) {
                count.textContent = n === rows.length ? n + '+ new' : n + ' new';
                count.hidden = false;
            }
        } catch { /* Activity remains usable if browser storage is disabled. */ }
    }
    function recordSeen() {
        if (recorded || !mobile.matches || !panel.open || document.visibilityState !== 'visible') return;
        const bounds = panel.querySelector('summary').getBoundingClientRect();
        if (!bounds.height || bounds.bottom <= 0 || bounds.top >= window.innerHeight) return;
        try {
            const previous = localStorage.getItem(key);
            if (!valid(previous) || compare(latest, previous) > 0) localStorage.setItem(key, latest);
            recorded = true;
        } catch { /* No persistent marker in private/restricted storage. */ }
    }
    function update() { initialize(); recordSeen(); }
    mobile.addEventListener('change', update);
    panel.addEventListener('toggle', update);
    document.addEventListener('visibilitychange', update);
    if ('IntersectionObserver' in window) {
        const observer = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) update();
        });
        observer.observe(panel.querySelector('summary'));
    } else {
        window.addEventListener('scroll', update, { passive: true });
    }
    update();
})();

