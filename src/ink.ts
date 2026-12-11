export type DrawingTool = "pen" | "highlighter";
export type InkTool = DrawingTool | "eraser";

export interface InkPoint {
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  x: number;
  y: number;
}

export interface InkStroke {
  color: string;
  id: string;
  opacity: number;
  /** Zero-based PDF page index. Only set for PDF strokes. */
  page?: number;
  /** Logical page width the stroke width refers to. Only set for PDF strokes. */
  pageWidth?: number;
  points: InkPoint[];
  tool: DrawingTool;
  width: number;
}

export interface ToolStyle {
  color: string;
  opacity: number;
  width: number;
}

export interface ToolPreferences {
  highlighter: ToolStyle;
  pen: ToolStyle;
}

/** The part of the plugin that annotation views read from and write to. */
export interface AnnotationStore {
  getAnnotations(filePath: string): InkStroke[];
  getPreferences(): ToolPreferences;
  saveAnnotations(filePath: string, strokes: InkStroke[]): Promise<void>;
  savePreferences(preferences: ToolPreferences): Promise<void>;
}

export function strokeOutlineToSvgPath(outline: number[][]): string {
  if (outline.length < 3) {
    return "";
  }
  let path = `M ${outline[0][0].toFixed(2)} ${outline[0][1].toFixed(2)}`;
  for (let index = 1; index < outline.length - 1; index += 1) {
    const point = outline[index];
    const next = outline[index + 1];
    path += ` Q ${point[0].toFixed(2)} ${point[1].toFixed(2)} ${((point[0] + next[0]) / 2).toFixed(2)} ${((point[1] + next[1]) / 2).toFixed(2)}`;
  }
  return `${path} Z`;
}

export function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0 && dy === 0) {
    return Math.hypot(px - ax, py - ay);
  }
  const ratio = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy), 0, 1);
  return Math.hypot(px - (ax + ratio * dx), py - (ay + ratio * dy));
}

export function touchMapDistance(touches: Map<number, { x: number; y: number }>): number {
  const points = Array.from(touches.values());
  if (points.length < 2) {
    return 0;
  }
  return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
}

export function touchMapCenter(touches: Map<number, { x: number; y: number }>): { x: number; y: number } {
  const points = Array.from(touches.values()).slice(0, 2);
  if (points.length === 0) {
    return { x: 0, y: 0 };
  }
  const total = points.reduce(
    (result, point) => ({ x: result.x + point.x, y: result.y + point.y }),
    { x: 0, y: 0 }
  );
  return { x: total.x / points.length, y: total.y / points.length };
}

export function cloneStroke(stroke: InkStroke): InkStroke {
  return {
    ...stroke,
    points: stroke.points.map((point) => ({ ...point }))
  };
}

export function makeStrokeId(): string {
  return `stroke-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
