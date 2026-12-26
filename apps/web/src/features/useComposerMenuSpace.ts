import { useLayoutEffect, type RefObject } from 'react';

// Both pickers are anchored to the composer. In an empty conversation its
// position can change independently of the viewport (examples, chips, etc.).
export function useComposerMenuSpace(ref: RefObject<HTMLDivElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const menu = ref.current;
    const composer = menu?.closest('.composer');
    const conversation = composer?.closest('.conversation');
    if (!open || !menu || !composer || !conversation) return;
    const header = conversation.querySelector('.conversation-header');
    const position = () => {
      const bounds = conversation.getBoundingClientRect();
      const anchor = composer.getBoundingClientRect();
      const top = Math.max(0, header?.getBoundingClientRect().bottom ?? bounds.top);
      const bottom = Math.min(window.innerHeight, bounds.bottom);
      const above = anchor.top - top - 12;
      const below = bottom - anchor.bottom - 12;
      const flip = above < 150 && below > above;
      menu.toggleAttribute('data-below', flip);
      menu.style.setProperty('--composer-menu-room', Math.max(0, Math.floor(flip ? below : above)) + 'px');
    };
    position();
    const observer = new ResizeObserver(position);
    for (const element of [composer, composer.parentElement, conversation, header, conversation.querySelector('.messages')])
      if (element) observer.observe(element);
    window.addEventListener('resize', position);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [ref, open]);
}
