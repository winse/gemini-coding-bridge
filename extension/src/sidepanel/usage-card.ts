export interface UsageCardOptions {
  onOpenUsagePage?: () => void;
}

/** Minimal Usage header: title on the left, link to gemini.google.com/usage on the right. */
export function renderUsageCard(opts: UsageCardOptions = {}): HTMLElement {
  const card = document.createElement('section');
  card.className = 'gcb-card gcb-usage-card';
  card.dataset.testid = 'card-usage';

  const header = document.createElement('div');
  header.className = 'gcb-usage-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'gcb-usage-title-wrap';
  const titleEl = document.createElement('span');
  titleEl.className = 'gcb-usage-kicker';
  titleEl.textContent = 'Usage';
  titleWrap.appendChild(titleEl);

  const headerRight = document.createElement('div');
  headerRight.className = 'gcb-usage-header-actions';
  if (opts.onOpenUsagePage) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'gcb-usage-link-btn';
    openBtn.dataset.testid = 'btn-open-usage-page';
    openBtn.title = '打开 gemini.google.com/usage 查看详情';
    openBtn.textContent = '详情 ↗';
    openBtn.addEventListener('click', () => opts.onOpenUsagePage?.());
    headerRight.appendChild(openBtn);
  }

  header.append(titleWrap, headerRight);
  card.appendChild(header);
  return card;
}
