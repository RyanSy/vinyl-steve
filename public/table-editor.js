(() => {
    const dialog = document.getElementById('table-editor');
    if (!dialog?.showModal) return;
    const form = dialog.querySelector('form');
    const count = form.querySelector('#table-count');
    const notice = form.querySelector('#table-notice');
    const email = notice.querySelector('input');
    const error = form.querySelector('[role=alert]');
    const save = form.querySelector('[type=submit]');
    const cancel = form.querySelector('[type=button]');
    let current, busy = false;

    function preview() {
        const available = count.valueAsNumber;
        const valid = count.validity.valid && Number.isSafeInteger(available + current.reserved);
        form.querySelector('#table-total').textContent = valid
            ? current.reserved + ' reserved + ' + available + ' available = ' +
                (current.reserved + available) + ' total' : '';
        notice.hidden = !(valid && current.waiting && available > current.previous);
        if (notice.hidden) email.checked = false;
        save.disabled = busy || !valid || available === current.previous;
    }

    document.querySelectorAll('.edit-tables').forEach(button => {
        const { id, date, label, reserved, available, waiting } = button.dataset;
        if (!available || !Number.isSafeInteger(+available) || +available < 0) return;
        button.hidden = false;
        button.addEventListener('click', () => {
            current = { id, date, reserved: +reserved, previous: +available, waiting: +waiting };
            form.querySelector('#table-show').textContent = label;
            count.value = available;
            email.checked = false;
            error.textContent = '';
            preview();
            dialog.showModal();
            count.select();
        });
    });
    count.addEventListener('input', preview);
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy || save.disabled) return;
        const { id, date, reserved, previous } = current;
        const available = count.valueAsNumber;
        busy = save.disabled = cancel.disabled = count.disabled = email.disabled = true;
        error.textContent = 'Saving…';
        try {
            const result = await fetch('/admin/shows/' + id + '/availability', {
                method: 'POST', redirect: 'error',
                headers: { 'Content-Type': 'application/json', 'X-VinylSteve': 'dashboard' },
                body: JSON.stringify({ date, reserved, previous, available, notify: email.checked })
            });
            if (result.status === 409) {
                error.textContent = 'The show or table counts changed. Reload the dashboard before editing.';
                return;
            }
            if (!result.ok || (await result.json()).available !== available) throw new Error();
            window.location.reload();
        } catch {
            error.textContent = 'Could not confirm the update. Reload to check availability before trying again.';
        } finally {
            busy = cancel.disabled = count.disabled = email.disabled = false;
            preview();
        }
    });
})();
