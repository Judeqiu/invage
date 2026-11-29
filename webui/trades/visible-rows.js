/* Keep the complete scroll range while mounting only the current viewport. */
(() => {
  function mount(table, scroll, rows, renderRow, decorate) {
    const body = table.tBodies[0];
    const headerHeight = table.tHead.getBoundingClientRect().height;
    let estimate = headerHeight;
    const measured = new Map();
    let active = true, frame = 0, first = -1, last = -1;
    let offsets = [];
    const rebuildOffsets = () => {
      offsets = [0];
      for (let index = 0; index < rows.length; index++) offsets.push(offsets[index] + (measured.get(index) ?? estimate));
    };
    const spacer = (height, columns) => height > 0
      ? `<tr aria-hidden="true"><td colspan="${columns}" style="height:${height}px;padding:0;border:0"></td></tr>`
      : '';
    const columns = table.tHead.rows[0].cells.length;
    const position = pixels => {
      let low = 0, high = rows.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (offsets[middle + 1] <= pixels) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    function paint() {
      frame = 0;
      if (!active || !table.isConnected || scroll.clientHeight === 0) return;
      if (!estimate) {
        estimate = table.tHead.getBoundingClientRect().height;
        if (!estimate) return;
        rebuildOffsets();
      }
      const top = scroll.scrollTop;
      const height = Math.max(scroll.clientHeight, Number.parseFloat(getComputedStyle(scroll).maxHeight) || 0);
      const anchor = position(top);
      // One viewport of overscan keeps wheel and keyboard scrolling continuous.
      const start = position(Math.max(0, top - height));
      const end = Math.min(rows.length, position(top + 2 * height) + 1);
      if (start === first && end === last) return;
      const focused = document.activeElement?.closest('[data-row]')?.dataset.row;
      const relativeTop = top - offsets[anchor];
      first = start; last = end;
      body.innerHTML = spacer(offsets[start], columns) +
        rows.slice(start,end).map(renderRow).join('') + spacer(offsets[rows.length] - offsets[end], columns);
      const nodes = [...body.querySelectorAll('[data-row]')];
      nodes.forEach((node, index) => {
        node.setAttribute('aria-rowindex', String(start + index + 2));
        measured.set(start + index, node.getBoundingClientRect().height);
      });
      if (nodes.length) {
        estimate = [...measured.values()].reduce((sum, size) => sum + size, 0) / measured.size;
        rebuildOffsets();
        if (start) body.rows[0].cells[0].style.height = `${offsets[start]}px`;
        if (end < rows.length) body.rows[body.rows.length - 1].cells[0].style.height = `${offsets[rows.length] - offsets[end]}px`;
        scroll.scrollTop = offsets[anchor] + relativeTop;
      }
      decorate();
      if (focused) nodes.find(node => node.dataset.row === focused)?.querySelector('[data-detail]')?.focus({ preventScroll: true });
    }
    const schedule = () => { if (active && !frame) frame = requestAnimationFrame(paint); };
    rebuildOffsets();
    table.setAttribute('aria-rowcount',String(rows.length + 1));
    scroll.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroll);
    paint();
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      scroll.removeEventListener('scroll',schedule);
    };
  }
  globalThis.TradeRowViewport = Object.freeze({ mount });
})();
