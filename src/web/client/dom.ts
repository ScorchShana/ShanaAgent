export function keyed<T extends HTMLElement>(element: T, key: string): T {
  element.dataset.key = key;
  return element;
}

function identity(node: Node): string {
  if (!(node instanceof Element)) return String(node.nodeType);
  return node.getAttribute("data-key") ?? `${node.tagName}:${node.getAttribute("class") ?? ""}`;
}

function patch(current: Node, next: Node): void {
  if (current instanceof Text && next instanceof Text) {
    if (next.data.startsWith(current.data)) {
      if (next.length !== current.length) current.appendData(next.data.slice(current.length));
    } else {
      current.replaceData(0, current.length, next.data);
    }
    return;
  }
  if (!(current instanceof Element) || !(next instanceof Element)) return;
  for (const name of current.getAttributeNames()) {
    if (!next.hasAttribute(name)) current.removeAttribute(name);
  }
  for (const name of next.getAttributeNames()) {
    const value = next.getAttribute(name)!;
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
  patchChildren(current, [...next.childNodes]);
}

export function patchChildren(parent: Element, children: readonly Node[]): void {
  const existing = new Map<string, Node[]>();
  for (const child of parent.childNodes) {
    const id = identity(child);
    const matches = existing.get(id);
    if (matches) matches.push(child);
    else existing.set(id, [child]);
  }

  let cursor = parent.firstChild;
  for (const desired of children) {
    const matches = existing.get(identity(desired));
    const current = matches?.shift();
    if (current && current !== desired) patch(current, desired);
    const child = current ?? desired;
    if (child !== cursor) parent.insertBefore(child, cursor);
    cursor = child.nextSibling;
  }
  for (const matches of existing.values()) for (const child of matches) parent.removeChild(child);
}

export function patchElement(current: Element, next: Element): void {
  patch(current, next);
}
