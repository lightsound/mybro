// The rows a list renders while a drag previews a reorder: its own rows, and
// a phantom slot for each row dragged in from another section. dnd.ts makes
// the order (previewOrder); the panels render and key the rows.

// a slot held open for a row dragged in from another section
export type PhantomSlot = { id: string; __phantom: true; sourceId: string };

export function isPhantomSlot(row: { id: string }): row is PhantomSlot {
  return (row as Partial<PhantomSlot>).__phantom === true;
}

// a preview row's list key: a phantom keys by the row it stands for
export function previewRowKey(row: { id: string }): string {
  return isPhantomSlot(row) ? `phantom:${row.sourceId}` : row.id;
}
