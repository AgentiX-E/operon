// Bind a data-only render tree to DOM nodes.
//
// The render tree carries text, tags and allowlisted attributes only. Text is
// written with createTextNode (never innerHTML), tags with createElement, and
// attributes with setAttribute, so a label that contains markup stays text.

export function mountTree(document, container, node) {
  container.replaceChildren(toDom(document, node));
}

function toDom(document, node) {
  if (node.kind === 'text') return document.createTextNode(node.text);
  const element = document.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) element.setAttribute(name, value);
  for (const child of node.children) element.appendChild(toDom(document, child));
  return element;
}
