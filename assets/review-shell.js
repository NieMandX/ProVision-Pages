(() => {
  'use strict';

  const launcher = document.getElementById('tools-toggle');
  const tools = document.getElementById('review-tools');
  const title = document.getElementById('tools-label');
  const stage = document.querySelector('.stage');
  const inspector = document.getElementById('inspector');
  const inspectorToggle = document.getElementById('inspector-toggle');
  const closeInspector = document.getElementById('close-inspector');
  const toolNames = {pan: 'Перемещение', draw: 'Отрезок', comment: 'Комментарий', erase: 'Ластик', measure: 'Рулетка', area: 'Площадь'};

  function updateLauncher() {
    const open = !tools.hidden;
    const mode = stage.dataset.tool;
    title.textContent = open ? 'Инструменты' : (toolNames[mode] || 'Инструменты');
    launcher.classList.toggle('active-tool', !!toolNames[mode]);
    const button = tools.querySelector('button[aria-pressed=true] use');
    const symbol = !open && toolNames[mode] && button ? button.getAttribute('href') : '#i-tools';
    launcher.querySelector('.dock-symbol use').setAttribute('href', symbol);
    launcher.setAttribute('aria-expanded', String(open));
    launcher.title = open ? 'Скрыть инструменты модели' : 'Показать инструменты модели';
  }

  function toggleTools() {
    tools.hidden = !tools.hidden;
    updateLauncher();
    if (!tools.hidden) {
      const selected = tools.querySelector('[aria-pressed=true]') || tools.querySelector('button');
      selected?.focus({preventScroll:true});
    } else {
      launcher.focus({preventScroll:true});
    }
  }

  launcher.addEventListener('click', toggleTools);
  new MutationObserver(updateLauncher).observe(stage, {attributes:true, attributeFilter:['data-tool']});
  closeInspector.addEventListener('click', () => inspectorToggle.focus({preventScroll:true}));
  inspector.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.key !== 'Escape' || event.target.matches('input,select,textarea') ||
        inspector.querySelector('[aria-pressed=true][id^="pv-"]')) return;
    closeInspector.click();
    event.preventDefault();
  });
  tools.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !tools.hidden) toggleTools();
  });
  updateLauncher();
})();
