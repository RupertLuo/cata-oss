import { Group, Rect } from 'react-konva'
import type { RenderNode } from '@genoffice/pptx-render'

/** Mirrors native group transforms; source overlays never enter the slide model. */
export function SourceElementOutline({ node, targetId }: { node: RenderNode; targetId: string }) {
  const { box } = node
  if (node.id !== targetId && node.type !== 'group') return null
  return <Group x={box.x + (box.flipH ? box.w : 0)} y={box.y + (box.flipV ? box.h : 0)}
    rotation={box.rotationDeg} scaleX={box.flipH ? -1 : 1} scaleY={box.flipV ? -1 : 1} listening={false}>
    {node.id === targetId
      ? <Rect name="source-evidence-outline" width={box.w} height={box.h} stroke="#b48b20" strokeWidth={3} fill="rgba(233,188,65,0.18)" listening={false} />
      : node.type === 'group' ? node.children.map(child => <SourceElementOutline key={child.id} node={child} targetId={targetId} />) : null}
  </Group>
}
