import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { plainTextForDisplay } from "../../../shared/display-text.js";

export interface TspNode {
  id: string;
  k: "col" | "row" | "text" | "code" | "button";
  p?: Record<string, unknown>;
  c?: TspNode[];
}

export function textNode(id: string, text: string, tone?: string): TspNode {
  return { id, k: "text", p: { text: plainTextForDisplay(text), wrap: "word", tone } };
}

export class ToolText extends Text {
  constructor(
    private readonly source: string,
    private readonly tone?: string,
  ) {
    super(source, 0, 0);
  }

  toNode(id: string): TspNode {
    return textNode(id, this.source, this.tone);
  }
}

export class ToolBlock extends Container {
  constructor(readonly toNode: (id: string) => TspNode) {
    super();
  }
}

function project(components: Component[], id: string): TspNode {
  const c: TspNode[] = [];
  for (const child of components) {
    const childId = `${id}.${c.length}`;
    if (child instanceof ToolText || child instanceof ToolBlock) {
      c.push(child.toNode(childId));
    } else if (child instanceof Container) {
      c.push(project(child.children, childId));
    }
  }
  return { id, k: "col", p: { gap: "xs" }, c };
}

export class ToolLayout implements Component {
  private header: Component | null = null;
  private body: Component | null = null;
  private footer: Component | null = null;
  private spacing = true;

  setHeader(component: Component | null): this {
    this.header = component;
    return this;
  }

  setBody(component: Component | null): this {
    this.body = component;
    return this;
  }

  setFooter(component: Component | null): this {
    this.footer = component;
    return this;
  }

  withSectionSpacing(enabled?: boolean): this {
    this.spacing = Boolean(enabled);
    return this;
  }

  invalidate(): void {
    for (const component of this.sections()) {
      component.invalidate?.();
    }
  }

  renderTsp(): TspNode {
    return project(this.sections(), "process");
  }

  render(width: number): string[] {
    const lines: string[] = [];

    for (const component of this.sections()) {
      lines.push(...component.render(width));
    }

    return lines;
  }

  private sections(): Component[] {
    const sections: Component[] = [];

    if (this.header) {
      sections.push(this.header);
    }

    if (this.spacing && this.header && this.body) {
      sections.push(new Spacer(1));
    }

    if (this.body) {
      sections.push(this.body);
    }

    if (this.spacing && (this.header || this.body) && this.footer) {
      sections.push(new Spacer(1));
    }

    if (this.footer) {
      sections.push(this.footer);
    }

    return sections;
  }
}
