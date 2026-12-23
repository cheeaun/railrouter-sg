/**
 * Packs rectangles into a square atlas using the binary-tree guillotine
 * algorithm from the Facet Studios sprite generator.
 *
 * The algorithm was reverse-engineered from the client script served at
 * https://www.facetstudios.com/sprite-generator/script (fetched 2026-12-23).
 * It is a sibling of Jake Gordon's binary-tree bin packer, with two important
 * differences: the split axis is chosen from the leftover space instead of
 * always splitting into fixed down/right children, and a failed attempt
 * restarts on a canvas that grows by one pixel per axis rather than growing
 * the tree incrementally.
 *
 * Steps per attempt:
 *   1. Sort items by descending width (stable, so ties keep the caller's order).
 *   2. Start with a clean binary tree whose root covers the whole square sheet.
 *   3. Insert every item in sorted order using first-fit:
 *      - internal nodes recurse into the left child, then the right child;
 *      - a leaf that is filled or too small rejects the item;
 *      - an exact fit marks the leaf filled;
 *      - otherwise the leaf is split into two disjoint children:
 *          leftoverWidth > leftoverHeight -> vertical split
 *            (left = item width × full height, right = the rest),
 *          otherwise -> horizontal split
 *            (left = full width × item height, right = the rest).
 *        The item is then inserted into the left child, which always starts at
 *        the leaf's top-left corner.
 *   4. If every item was placed, return the sheet. Otherwise increment the
 *      sheet side by 1 and repeat with a fresh tree.
 *
 * Because the two children partition their parent and filled leaves are never
 * visited again, placed items can never overlap. There are no gutters between
 * items. The loop starts at the largest item side; any smaller square could
 * not fit that item anyway, so the result is identical to Facet's 1px growth
 * from 1×1, without the wasted attempts. (Facet's optional Power-of-2 and
 * linear modes, including the Power-of-2 table's 6/8 typo, are not used here.)
 *
 * @param {{ width: number, height: number, x?: number, y?: number }[]} items
 * @returns {{ width: number, height: number, items: object[] }}
 *   The sheet size and the items in packing order, each augmented with x/y.
 */
export function packSprites(items) {
  if (items.length === 0) return { width: 0, height: 0, items: [] };

  const sorted = [...items].sort((a, b) => b.width - a.width);

  const insertRect = (node, img) => {
    if (node.left) {
      return insertRect(node.left, img) || insertRect(node.right, img);
    }
    if (node.filled || img.w > node.rect.w || img.h > node.rect.h) {
      return null;
    }
    if (img.w === node.rect.w && img.h === node.rect.h) {
      node.filled = true;
      return node;
    }

    node.left = { rect: null, left: null, right: null, filled: false };
    node.right = { rect: null, left: null, right: null, filled: false };
    const rect = node.rect;
    if (rect.w - img.w > rect.h - img.h) {
      node.left.rect = { x: rect.x, y: rect.y, w: img.w, h: rect.h };
      node.right.rect = {
        x: rect.x + img.w,
        y: rect.y,
        w: rect.w - img.w,
        h: rect.h,
      };
    } else {
      node.left.rect = { x: rect.x, y: rect.y, w: rect.w, h: img.h };
      node.right.rect = {
        x: rect.x,
        y: rect.y + img.h,
        w: rect.w,
        h: rect.h - img.h,
      };
    }
    return insertRect(node.left, img);
  };

  let side = Math.max(
    ...sorted.map((item) => Math.max(item.width, item.height)),
  );
  for (;;) {
    const root = {
      rect: { x: 0, y: 0, w: side, h: side },
      left: null,
      right: null,
      filled: false,
    };
    let placed = 0;
    for (const item of sorted) {
      const node = insertRect(root, { w: item.width, h: item.height });
      if (node) {
        item.x = node.rect.x;
        item.y = node.rect.y;
        placed += 1;
      }
    }
    if (placed === sorted.length) {
      return { width: side, height: side, items: sorted };
    }
    side += 1;
  }
}
