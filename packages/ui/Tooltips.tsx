import { useEffect, useId } from 'react';
import './tooltips.css';

const selector = '[data-tooltip], button.icon-button[aria-label]';

function trigger(node: EventTarget | null) {
  return node instanceof Element ? node.closest<HTMLElement>(selector) : null;
}

function position(tip: HTMLElement, anchor: HTMLElement) {
  const box = anchor.getBoundingClientRect();
  const { width, height } = tip.getBoundingClientRect();
  const edge = 8;
  const gap = 9;
  const right = document.documentElement.clientWidth - width - edge;
  const bottom = document.documentElement.clientHeight - height - edge;
  let x = box.left + (box.width - width) / 2;
  let y = box.top - height - gap;
  if (y < edge) y = box.bottom + gap;
  if (anchor.dataset.tooltipSide === 'right' || y > bottom) {
    if (box.right + gap <= right || box.left - gap - width >= edge) {
      x = box.right + gap <= right ? box.right + gap : box.left - gap - width;
      y = box.top + (box.height - height) / 2;
    }
  }
  tip.style.left = Math.max(edge, Math.min(x, right)) + 'px';
  tip.style.top = Math.max(edge, Math.min(y, bottom)) + 'px';
}

// One delegated tooltip per window, including controls in portals and popovers.
export function Tooltips() {
  const id = useId();
  useEffect(() => {
    const tip = document.createElement('div');
    tip.id = id;
    tip.className = 'ui-tooltip';
    tip.setAttribute('role', 'tooltip');
    tip.popover = 'manual';
    let active: HTMLElement | null = null;
    let keyboard = false;
    let timer: number | undefined;
    const changes = new MutationObserver(render);
    const visibility = new IntersectionObserver(([entry]) => {
      if (entry.target === active && !entry.isIntersecting) hide();
    });

    function hide() {
      window.clearTimeout(timer);
      changes.disconnect();
      visibility.disconnect();
      if (active?.getAttribute('aria-describedby') === id)
        active.removeAttribute('aria-describedby');
      active = null;
      tip.remove();
    }

    function render() {
      if (
        !active?.getClientRects().length ||
        active.matches('[aria-haspopup][aria-expanded="true"]') ||
        (active instanceof HTMLButtonElement &&
          active.popoverTargetElement?.matches(':popover-open'))
      ) {
        return hide();
      }
      const text = active.dataset.tooltip ?? active.getAttribute('aria-label');
      if (!text) return hide();
      tip.textContent = text;
      if (active.dataset.tooltipKey) {
        const key = document.createElement('kbd');
        key.textContent = active.dataset.tooltipKey;
        tip.append(key);
      }
      if (!tip.isConnected) {
        (active.closest('dialog[open]') ?? document.body).append(tip);
        tip.showPopover?.();
        if (
          !active.hasAttribute('aria-describedby') &&
          !active.hasAttribute('aria-description') &&
          active.getAttribute('aria-label') !== text
        )
          active.setAttribute('aria-describedby', id);
        changes.observe(active, {
          attributeFilter: ['data-tooltip', 'data-tooltip-key', 'aria-label', 'aria-expanded'],
        });
        visibility.observe(active);
      }
      position(tip, active);
    }

    function show(next: HTMLElement | null, immediate: boolean) {
      if (next === active) return;
      hide();
      if (!next) return;
      active = next;
      // Escape restores focus to the trigger while its popover is still closing.
      // Wait for that operation to finish before opening the tooltip popover.
      if (immediate && !(next instanceof HTMLButtonElement && next.popoverTargetElement)) render();
      else timer = window.setTimeout(render, immediate ? 0 : 200);
    }

    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener(
      'pointerover',
      (event) => {
        if (event.pointerType !== 'touch' && !event.buttons) show(trigger(event.target), false);
      },
      options,
    );
    document.addEventListener(
      'pointerout',
      (event) => {
        if (event.pointerType === 'touch' && active?.hasAttribute('data-tooltip-toggle')) return;
        if (trigger(event.target) === active && trigger(event.relatedTarget) !== active) hide();
      },
      options,
    );
    document.addEventListener(
      'focusin',
      (event) => {
        if (keyboard && event.target instanceof Element && event.target.matches(':focus-visible')) {
          show(trigger(event.target), true);
        }
      },
      options,
    );
    document.addEventListener('focusout', hide, options);
    document.addEventListener(
      'pointerdown',
      (event) => {
        keyboard = false;
        if (active?.hasAttribute('data-tooltip-toggle') && trigger(event.target) === active) return;
        hide();
      },
      options,
    );
    document.addEventListener(
      'click',
      (event) => {
        const next = trigger(event.target);
        if (!next?.hasAttribute('data-tooltip-toggle')) return;
        const visible = next === active && tip.isConnected;
        hide();
        if (!visible) show(next, true);
      },
      options,
    );
    document.addEventListener(
      'keydown',
      () => {
        keyboard = true;
        hide();
      },
      options,
    );
    document.addEventListener(
      'scroll',
      () => {
        // Arrow keys can scroll the focused option into view after focusin.
        if (active?.matches(':focus-visible') && tip.isConnected) position(tip, active);
        else hide();
      },
      options,
    );
    window.addEventListener('resize', hide, options);
    window.addEventListener('blur', hide, { signal: controller.signal });
    return () => {
      controller.abort();
      hide();
    };
  }, [id]);
  return null;
}
