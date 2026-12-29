(() => {
    const controls=document.querySelector('.vs .filters');
    const input=controls.querySelector('input');
    const buttons=controls.querySelectorAll('button');
    const rows=[...document.querySelectorAll('[data-show]')];
    let kind='all';
    function filter() {
        const query=input.value.trim().toLowerCase();
        let count=0;
        for (const row of rows) {
            row.hidden=(kind!=='all' && !row.dataset.show.split(' ').includes(kind)) ||
                !row.textContent.toLowerCase().includes(query);
            if(!row.hidden) count++;
        }
        document.getElementById('none').hidden=!!count || !rows.length;
    }
    buttons.forEach(button=>button.addEventListener('click',()=>{
        kind=button.dataset.kind;
        buttons.forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
        filter();
    }));
    input.addEventListener('input',filter);
    controls.hidden=false;
})();
