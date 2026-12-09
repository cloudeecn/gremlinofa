/**
 * Name lookup and insertion for VFS tree `children` maps.
 *
 * The maps are plain objects keyed by file name, so `name in children` and
 * `children[name]` also see Object.prototype members (a file named
 * `constructor` would "exist" in every directory), and
 * `children['__proto__'] = node` replaces the map's prototype instead of
 * adding an entry, so the node never reaches the saved JSON. An own
 * `__proto__` key survives `JSON.parse`, `JSON.stringify`, spread and
 * `structuredClone`, so these two helpers are the only places that need care.
 */

import type { VfsNode } from '../../protocol/types';

export function getChildNode(children: Record<string, VfsNode>, name: string): VfsNode | undefined {
  return Object.hasOwn(children, name) ? children[name] : undefined;
}

export function setChildNode(children: Record<string, VfsNode>, name: string, node: VfsNode): void {
  Object.defineProperty(children, name, {
    value: node,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
