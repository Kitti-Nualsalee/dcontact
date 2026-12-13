import type { ComponentPropsWithoutRef } from 'react';
import { useInShell } from '@d-contact/ui-react';

/** #1184 U4.4: the page's outer element — inside a shell the shell owns the <main> landmark */
export function QmRoot(props: ComponentPropsWithoutRef<'main'>) {
  return useInShell() ? <div {...props} /> : <main {...props} />;
}
