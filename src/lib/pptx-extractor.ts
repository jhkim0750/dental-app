// src/lib/pptx-extractor.ts
import JSZip from "jszip";

export interface ExtractedSlide {
    slideNumber: number;
    stageNum: number | null;
    isRevision: boolean;
    revisionVersion: number; // ✨ 몇 번째 수정본인지 구분 (0: 원본, 1: 1차수정, 2: 2차수정...)
    rawText: string;
    annotatedElements: string[];
    compositedImages: string[];
  }
  
  export interface PptxTimelineSlide {
    slideNumber: number;
    stageNum: number | null;
    isRevision: boolean;
    revisionVersion: number; // ✨ 최신 수정본 타임라인 필터링용
    url: string;
  }

export interface PptxSummarySlide {
  slideNumber: number;
  stageNum: number | null;
  kind: "shell" | "setup"; // '쉘 작업 노트'(최종 요약) 우선, 없으면 '셋업 작업 노트'
  label: string;
  url: string; // 슬라이드 전체를 렌더링한 고해상도 이미지 (Base64)
}

export interface PptxEpisode {
  id: string;
  title: string;
  kind: "initial" | "refinement" | "resetup";
  dateStr: string;
  startSlide: number;
  endSlide: number;
  slideRange: string;
  stages: number[];
  stepSummary: string;
  targetSlides: ExtractedSlide[];
  timelineImages: PptxTimelineSlide[];
  summarySlides: PptxSummarySlide[]; // ✨ Work Summary 1번 슬라이드 삽입용 전체 슬라이드 이미지
}

export interface PptxScanResult {
  totalSlideCount: number;
  episodes: PptxEpisode[];
  allTargetSlides: ExtractedSlide[];
  allTimelineSlides: PptxTimelineSlide[];
  allSummarySlides: PptxSummarySlide[];
}

interface Transform {
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

interface TextRunItem {
  text: string;
  colorHex: string;
  bold: boolean;
  fontSizePt: number;
}

interface ParagraphRenderItem {
  runs: TextRunItem[];
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TextItem {
  text: string;
  rawDigits: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

interface LineItem {
  x: number;
  y: number;
  w: number;
  h: number;
  isHorizontal: boolean;
  isVertical: boolean;
}

interface OverlayShape {
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotRad: number;
  flipH: boolean;
  flipV: boolean;
  fillColor?: string;
  strokeColor?: string;
  strokeWidthEmu: number;
}

interface PicItem {
  embedId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cropL: number;
  cropT: number;
  cropR: number;
  cropB: number;
}

interface TableRenderItem {
  x: number;
  y: number;
  w: number;
  h: number;
  cells: { text: string; isRed: boolean; bgHex?: string }[][];
}

const DEFAULT_SCHEME_COLORS: Record<string, string> = {
  dk1: "000000",
  lt1: "FFFFFF",
  dk2: "1F497D",
  lt2: "EEECE1",
  tx1: "000000",
  tx2: "1F497D",
  bg1: "FFFFFF",
  bg2: "EEECE1",
  accent1: "4F81BD",
  accent2: "C0504D",
  accent3: "9BBB59",
  accent4: "8064A2",
  accent5: "4BACC6",
  accent6: "F79646",
};

const PRESET_COLOR_MAP: Record<string, string> = {
  red: "FF0000",
  yellow: "FFFF00",
  green: "00B050",
  lime: "00FF00",
  blue: "0070C0",
  black: "000000",
  white: "FFFFFF",
  orange: "FFC000",
};

function getLocalTag(node: Element): string {
  return node.localName || node.tagName.split(":").pop() || "";
}

function findFirstDescendant(parent: Element, localTagName: string): Element | null {
  const all = parent.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    if (getLocalTag(all[i]) === localTagName) return all[i];
  }
  return null;
}

function findDirectChild(parent: Element, localTagName: string): Element | null {
  for (let i = 0; i < parent.children.length; i++) {
    if (getLocalTag(parent.children[i]) === localTagName) return parent.children[i];
  }
  return null;
}

function extractColorHex(container: Element | null, themeMap: Record<string, string>): string | null {
  if (!container) return null;
  if (findDirectChild(container, "noFill")) return null;

  const srgb = findFirstDescendant(container, "srgbClr");
  if (srgb?.getAttribute("val")) return srgb.getAttribute("val")!.toUpperCase();

  const prst = findFirstDescendant(container, "prstClr");
  if (prst?.getAttribute("val")) {
    const key = prst.getAttribute("val")!.toLowerCase();
    if (PRESET_COLOR_MAP[key]) return PRESET_COLOR_MAP[key];
  }

  const scheme = findFirstDescendant(container, "schemeClr");
  if (scheme?.getAttribute("val")) {
    const key = scheme.getAttribute("val")!;
    return (themeMap[key] || DEFAULT_SCHEME_COLORS[key] || null)?.toUpperCase() || null;
  }

  return null;
}

function isRedColor(hex: string | null): boolean {
  if (!hex) return false;
  const clean = hex.replace("#", "").toUpperCase();
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return r > 165 && g < 95 && b < 95;
}

async function loadThemeColors(zip: JSZip, parser: DOMParser): Promise<Record<string, string>> {
  const map = { ...DEFAULT_SCHEME_COLORS };
  const themeFile = zip.file("ppt/theme/theme1.xml");
  if (!themeFile) return map;

  try {
    const xml = await themeFile.async("string");
    const doc = parser.parseFromString(xml, "application/xml");
    const clrScheme = findFirstDescendant(doc.documentElement, "clrScheme");
    if (clrScheme) {
      Array.from(clrScheme.children).forEach((child) => {
        const name = getLocalTag(child);
        const srgb = findFirstDescendant(child, "srgbClr")?.getAttribute("val");
        const sys = findFirstDescendant(child, "sysClr")?.getAttribute("lastClr");
        if (srgb) map[name] = srgb.toUpperCase();
        else if (sys) map[name] = sys.toUpperCase();
      });
    }
  } catch (e) {
    console.warn("테마 색상 파싱 생략:", e);
  }
  return map;
}

export async function extractPptxScanResult(file: File): Promise<PptxScanResult> {
  const zip = await JSZip.loadAsync(file);
  const parser = new DOMParser();
  const themeMap = await loadThemeColors(zip, parser);

  let slideWidthEmu = 12192000; // 기본 16:9 와이드
  let slideHeightEmu = 6858000;
  if (zip.file("ppt/presentation.xml")) {
    const presStr = await zip.file("ppt/presentation.xml")!.async("string");
    const presDoc = parser.parseFromString(presStr, "application/xml");
    const sldSz = findFirstDescendant(presDoc.documentElement, "sldSz");
    if (sldSz) {
      slideWidthEmu = parseInt(sldSz.getAttribute("cx") || "12192000", 10);
      slideHeightEmu = parseInt(sldSz.getAttribute("cy") || "6858000", 10);
    }
  }

  const slideFiles = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/)![1], 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/)![1], 10);
      return numA - numB;
    });

  interface RawEpisodeBucket {
    kind: "initial" | "refinement" | "resetup";
    headerLabel: string;
    dateStr: string;
    startSlide: number;
    endSlide: number;
    slides: ExtractedSlide[];
    hasRevisionSlides: boolean;
    revisionDateStr: string;
    stepSummaries: string[];
    timelineImages: PptxTimelineSlide[];
    summarySlides: (PptxSummarySlide & { isRevision: boolean })[];
    hasClosedCycle: boolean;
  }

  const buckets: RawEpisodeBucket[] = [];
  let currentBucket: RawEpisodeBucket = {
    kind: "initial",
    headerLabel: "초진 셋업",
    dateStr: "",
    startSlide: 1,
    endSlide: 1,
    slides: [],
    hasRevisionSlides: false,
    revisionDateStr: "",
    stepSummaries: [],
    timelineImages: [],
    summarySlides: [],
    hasClosedCycle: false,
  };
  buckets.push(currentBucket);

  const allTargetSlides: ExtractedSlide[] = [];
  const allTimelineSlides: PptxTimelineSlide[] = [];
  const allSummarySlides: PptxSummarySlide[] = [];

  let inRevisionZone = false;
  let revisionVersionCounter = 0; // ✨ 수정 차수 카운터 (0이면 수정 전 원본)
  let currentStageContext: number | null = 1;

  for (const slidePath of slideFiles) {
    const slideNum = parseInt(slidePath.match(/slide(\d+)\.xml/)![1], 10);
    const xmlStr = await zip.file(slidePath)!.async("string");
    const xmlDoc = parser.parseFromString(xmlStr, "application/xml");

    const relsPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
    const relMap: Record<string, string> = {};
    if (zip.file(relsPath)) {
      const relsStr = await zip.file(relsPath)!.async("string");
      const relsDoc = parser.parseFromString(relsStr, "application/xml");
      Array.from(relsDoc.getElementsByTagName("Relationship")).forEach((rel) => {
        const id = rel.getAttribute("Id");
        const target = rel.getAttribute("Target");
        if (id && target && target.includes("media/")) {
          relMap[id] = "ppt/" + target.replace(/^(\.\.\/)+/, "");
        }
      });
    }

    const textItems: TextItem[] = [];
    const paragraphRenderItems: ParagraphRenderItem[] = [];
    const lineItems: LineItem[] = [];
    const overlayShapes: OverlayShape[] = [];
    const picItems: PicItem[] = [];
    const tableBlocks: { y: number; text: string }[] = [];
    const tableRenderItems: TableRenderItem[] = [];
    const plainLines: string[] = [];
    let fullText = "";

    function traverseShapeTree(container: Element, tf: Transform) {
      for (let i = 0; i < container.children.length; i++) {
        const node = container.children[i];
        const tag = getLocalTag(node);

        if (tag === "grpSp") {
          const grpSpPr = findDirectChild(node, "grpSpPr");
          const xfrm = grpSpPr ? findDirectChild(grpSpPr, "xfrm") : null;
          let nextTf = tf;

          if (xfrm) {
            const off = findDirectChild(xfrm, "off");
            const ext = findDirectChild(xfrm, "ext");
            const chOff = findDirectChild(xfrm, "chOff");
            const chExt = findDirectChild(xfrm, "chExt");

            const gx = parseInt(off?.getAttribute("x") || "0", 10);
            const gy = parseInt(off?.getAttribute("y") || "0", 10);
            const gw = parseInt(ext?.getAttribute("cx") || "1", 10);
            const gh = parseInt(ext?.getAttribute("cy") || "1", 10);
            const cx = parseInt(chOff?.getAttribute("x") || "0", 10);
            const cy = parseInt(chOff?.getAttribute("y") || "0", 10);
            const cw = parseInt(chExt?.getAttribute("cx") || String(gw), 10) || 1;
            const ch = parseInt(chExt?.getAttribute("cy") || String(gh), 10) || 1;

            const sx = (tf.scaleX * gw) / cw;
            const sy = (tf.scaleY * gh) / ch;
            const ox = tf.offsetX + tf.scaleX * gx - sx * cx;
            const oy = tf.offsetY + tf.scaleY * gy - sy * cy;
            nextTf = { scaleX: sx, scaleY: sy, offsetX: ox, offsetY: oy };
          }
          traverseShapeTree(node, nextTf);
          continue;
        }

        const extractBox = (spPrOwner: Element) => {
          const spPr = findDirectChild(spPrOwner, "spPr") || findFirstDescendant(spPrOwner, "xfrm")?.parentElement;
          const xfrm = spPr ? findDirectChild(spPr, "xfrm") : findFirstDescendant(spPrOwner, "xfrm");
          const off = xfrm ? findDirectChild(xfrm, "off") : null;
          const ext = xfrm ? findDirectChild(xfrm, "ext") : null;
          const rawX = parseInt(off?.getAttribute("x") || "0", 10);
          const rawY = parseInt(off?.getAttribute("y") || "0", 10);
          const rawW = parseInt(ext?.getAttribute("cx") || "0", 10);
          const rawH = parseInt(ext?.getAttribute("cy") || "0", 10);
          const rotAttr = parseInt(xfrm?.getAttribute("rot") || "0", 10);
          const rotRad = ((rotAttr / 60000) * Math.PI) / 180;
          const flipH = xfrm?.getAttribute("flipH") === "1";
          const flipV = xfrm?.getAttribute("flipV") === "1";

          return {
            spPr,
            x: tf.offsetX + tf.scaleX * rawX,
            y: tf.offsetY + tf.scaleY * rawY,
            w: tf.scaleX * rawW,
            h: tf.scaleY * rawH,
            rotRad,
            flipH,
            flipV,
          };
        };

        if (tag === "sp" || tag === "cxnSp") {
          const { spPr, x, y, w, h, rotRad, flipH, flipV } = extractBox(node);

          const txBody = findDirectChild(node, "txBody");
          let hasText = false;
          if (txBody) {
            const paragraphs = Array.from(txBody.children).filter((c) => getLocalTag(c) === "p");
            const pCount = Math.max(1, paragraphs.length);
            paragraphs.forEach((p, pIdx) => {
              const runs = Array.from(p.getElementsByTagName("*")).filter((el) => getLocalTag(el) === "r");
              let lineText = "";
              let plainLine = "";
              const renderRuns: TextRunItem[] = [];

              for (const r of runs) {
                const tNode = findDirectChild(r, "t");
                const t = tNode?.textContent || "";
                if (!t) continue;
                const rPr = findDirectChild(r, "rPr");
                const solidFill = rPr ? findDirectChild(rPr, "solidFill") : null;
                const hex = extractColorHex(solidFill, themeMap);
                const szAttr = parseInt(rPr?.getAttribute("sz") || "1400", 10); // 100분의 1 pt
                const bold = rPr?.getAttribute("b") === "1";

                lineText += isRedColor(hex) ? `[RED:${t}]` : t;
                plainLine += t;
                renderRuns.push({
                  text: t,
                  colorHex: hex ? `#${hex}` : "#111827",
                  bold,
                  fontSizePt: Math.max(9, Math.min(36, szAttr / 100)),
                });
              }
              if (plainLine.trim()) {
                hasText = true;
                plainLines.push(plainLine.trim());
                fullText += plainLine.trim() + "\n";
                const estY = y + (h / pCount) * pIdx;
                const estH = h / pCount;
                textItems.push({
                  text: lineText.trim(),
                  rawDigits: plainLine.trim(),
                  x,
                  y: estY,
                  w,
                  h: estH,
                  cx: x + w / 2,
                  cy: estY + estH / 2,
                });
                paragraphRenderItems.push({
                  runs: renderRuns,
                  x,
                  y: estY,
                  w,
                  h: estH,
                });
              }
            });
          }

          const prstGeom = spPr ? findFirstDescendant(spPr, "prstGeom")?.getAttribute("prst") : null;
          const custGeom = spPr ? findFirstDescendant(spPr, "custGeom") : null;

          const isLineGeom = tag === "cxnSp" || prstGeom === "line" || prstGeom === "straightConnector1";
          const isThinHorizontal = h < 45000 && w > 120000;
          const isThinVertical = w < 45000 && h > 120000;

          if (isLineGeom || (!hasText && (isThinHorizontal || isThinVertical))) {
            lineItems.push({
              x,
              y,
              w,
              h,
              isHorizontal: w >= h * 2.5,
              isVertical: h >= w * 2.5,
            });
          }

          if (!hasText && (prstGeom || custGeom || tag === "cxnSp") && (w > 0 || h > 0)) {
            let fillColor: string | undefined;
            let strokeColor: string | undefined;
            let strokeWidthEmu = 19050;

            const hasExplicitNoFill = spPr ? Boolean(findDirectChild(spPr, "noFill")) : false;
            const ln = spPr ? findDirectChild(spPr, "ln") : null;
            const hasExplicitNoLine = ln ? Boolean(findDirectChild(ln, "noFill")) : false;

            if (spPr) {
              if (!hasExplicitNoFill) {
                const directSolidFill = findDirectChild(spPr, "solidFill");
                const fillHex = extractColorHex(directSolidFill, themeMap);
                if (fillHex) fillColor = `#${fillHex}`;
              }

              if (ln && !hasExplicitNoLine) {
                const wAttr = ln.getAttribute("w");
                if (wAttr) strokeWidthEmu = parseInt(wAttr, 10);
                const lnFill = findDirectChild(ln, "solidFill");
                const lnHex = extractColorHex(lnFill, themeMap);
                if (lnHex) strokeColor = `#${lnHex}`;
              }
            }

            const styleNode = findDirectChild(node, "style");
            if (styleNode) {
              if (!strokeColor && !hasExplicitNoLine) {
                const lnRef = findDirectChild(styleNode, "lnRef");
                if (lnRef && lnRef.getAttribute("idx") !== "0") {
                  const refHex = extractColorHex(lnRef, themeMap);
                  if (refHex) strokeColor = `#${refHex}`;
                }
              }
              if (!fillColor && !hasExplicitNoFill && !isLineGeom) {
                const fillRef = findDirectChild(styleNode, "fillRef");
                if (fillRef && fillRef.getAttribute("idx") !== "0") {
                  const refHex = extractColorHex(fillRef, themeMap);
                  if (refHex) fillColor = `#${refHex}`;
                }
              }
            }

            if (fillColor || strokeColor) {
              overlayShapes.push({
                type: prstGeom || (tag === "cxnSp" ? "line" : "rect"),
                x,
                y,
                w,
                h,
                rotRad,
                flipH,
                flipV,
                fillColor,
                strokeColor,
                strokeWidthEmu,
              });
            }
          }
        }

        if (tag === "pic") {
          const { x, y, w, h } = extractBox(node);
          const blipFill = findDirectChild(node, "blipFill");
          const blip = blipFill ? findFirstDescendant(blipFill, "blip") : null;
          const embedId = blip?.getAttribute("r:embed") || blip?.getAttribute("embed");
          const srcRect = blipFill ? findDirectChild(blipFill, "srcRect") : null;

          const cropL = parseInt(srcRect?.getAttribute("l") || "0", 10) / 100000;
          const cropT = parseInt(srcRect?.getAttribute("t") || "0", 10) / 100000;
          const cropR = parseInt(srcRect?.getAttribute("r") || "0", 10) / 100000;
          const cropB = parseInt(srcRect?.getAttribute("b") || "0", 10) / 100000;

          if (embedId) {
            picItems.push({ embedId, x, y, w, h, cropL, cropT, cropR, cropB });
          }
        }

        if (tag === "graphicFrame") {
          const { x, y, w, h } = extractBox(node);
          const tbl = findFirstDescendant(node, "tbl");
          if (tbl) {
            const rows = Array.from(tbl.children).filter((c) => getLocalTag(c) === "tr");
            const matrix: string[][] = [];
            const rawMatrix: string[][] = [];
            const renderCells: { text: string; isRed: boolean; bgHex?: string }[][] = [];

            for (const tr of rows) {
              const cells = Array.from(tr.children).filter((c) => getLocalTag(c) === "tc");
              const rowFormatted: string[] = [];
              const rowPlain: string[] = [];
              const rowRender: { text: string; isRed: boolean; bgHex?: string }[] = [];

              for (const tc of cells) {
                const tcPr = findDirectChild(tc, "tcPr");
                const bgFill = tcPr ? findDirectChild(tcPr, "solidFill") : null;
                const bgHexRaw = extractColorHex(bgFill, themeMap);

                const runs = Array.from(tc.getElementsByTagName("*")).filter((el) => getLocalTag(el) === "r");
                if (runs.length === 0) {
                  const txt = (tc.textContent || "").trim();
                  rowFormatted.push(txt);
                  rowPlain.push(txt);
                  rowRender.push({ text: txt, isRed: false, bgHex: bgHexRaw ? `#${bgHexRaw}` : undefined });
                  fullText += txt + " ";
                } else {
                  let cellF = "";
                  let cellP = "";
                  let hasRedInCell = false;
                  for (const r of runs) {
                    const t = findDirectChild(r, "t")?.textContent || "";
                    const rPr = findDirectChild(r, "rPr");
                    const solidFill = rPr ? findDirectChild(rPr, "solidFill") : null;
                    const hex = extractColorHex(solidFill, themeMap);
                    const red = isRedColor(hex);
                    if (red && t.trim()) hasRedInCell = true;
                    cellF += red ? `[RED:${t}]` : t;
                    cellP += t;
                    fullText += t;
                  }
                  rowFormatted.push(cellF.trim());
                  rowPlain.push(cellP.trim());
                  rowRender.push({
                    text: cellP.trim(),
                    isRed: hasRedInCell,
                    bgHex: bgHexRaw ? `#${bgHexRaw}` : undefined,
                  });
                }
              }
              matrix.push(rowFormatted);
              rawMatrix.push(rowPlain);
              renderCells.push(rowRender);
              fullText += "\n";
            }

            tableRenderItems.push({ x, y, w, h, cells: renderCells });

            const is2x2ToothGrid =
              rawMatrix.length === 2 &&
              rawMatrix[0].length === 2 &&
              rawMatrix[1].length === 2 &&
              rawMatrix.flat().some((c) => /^[1-8A-Ea-e\s]+$/.test(c)) &&
              rawMatrix.flat().every((c) => c === "" || /^[1-8A-Ea-e\s]+$/.test(c));

            if (is2x2ToothGrid) {
              const fdiTeeth = convertQuadrantsToFDI(
                rawMatrix[0][0],
                rawMatrix[0][1],
                rawMatrix[1][0],
                rawMatrix[1][1]
              );
              tableBlocks.push({
                y,
                text: `[치식십자선(표) x=${Math.round(x / 10000)}, 중앙Y=${Math.round(y / 10000)}] 상악치아(UR+UL)=${JSON.stringify(fdiTeeth.upper)}, 하악치아(LR+LL)=${JSON.stringify(fdiTeeth.lower)}, 전체=${JSON.stringify(fdiTeeth.all)}`,
              });
            } else {
              const tableLines = matrix.map((r) => `| ${r.join(" | ")} |`);
              tableBlocks.push({
                y,
                text: `[TABLE y=${Math.round(y / 10000)}]\n${tableLines.join("\n")}`,
              });
            }
          }
        }
      }
    }

    const spTree = findFirstDescendant(xmlDoc.documentElement, "spTree");
    if (spTree) {
      traverseShapeTree(spTree, { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 });
    }

    // 0. 앞쪽 작성법 안내/예시 슬라이드 제외
    const isInstructionGuide =
      fullText.includes("약속합니다") ||
      fullText.includes("예로 들어 보이겠습니다") ||
      /아래\s*[1-4]\s*:/.test(fullText);
    if (isInstructionGuide) continue;

// 1. 리파인먼트 / RESETUP 제목 줄 감지
    const resetupLine = plainLines.find((l) =>
      /^(\*+\s*)?(RESETUP|Re-setup|리셋업)(\s*(의뢰|요청))?\s*([_:\-\s]+\d{4,8}|\s*$)/i.test(l)
    );
    const refineLine = plainLines.find((l) =>
      /^(\*+\s*)?(\d+\s*차\s*)?(리파인먼트|리파인|Refinement)(\s*(의뢰|요청))?\s*([_:\-\s]+\d{4,8}|[_:\-]\s*|\s*$)/i.test(l)
    );

    // ✨ 날짜가 중간에 끼어 있어도(**셋업 작업 노트_261223_수정) 완벽히 수정 헤더로 감지
    const revisionHeaderLine = plainLines.find((l) =>
      /^\*+\s*셋업\s*(작업\s*노트|에\s*대해서)[^\n\r]*수정/i.test(l)
    );

    const isNewSetupAfterShellClose =
      !resetupLine &&
      !refineLine &&
      !revisionHeaderLine &&
      currentBucket.hasClosedCycle &&
      currentBucket.slides.length > 0 &&
      plainLines.some((l) => /^\*+\s*셋업\s*(작업\s*노트|에\s*대해서)/i.test(l));

    if (resetupLine || refineLine || isNewSetupAfterShellClose) {
      const targetHeader = resetupLine || refineLine || "";
      const isResetup = Boolean(resetupLine);
      const dateCode = targetHeader.match(/(\d{6})/)?.[1] || "";
      currentBucket = {
        kind: isResetup ? "resetup" : "refinement",
        headerLabel: isResetup ? "RESETUP" : "리파인먼트",
        dateStr: dateCode,
        startSlide: slideNum,
        endSlide: slideNum,
        slides: [],
        hasRevisionSlides: false,
        revisionDateStr: "",
        stepSummaries: [],
        timelineImages: [],
        summarySlides: [],
        hasClosedCycle: false,
      };
      buckets.push(currentBucket);
      inRevisionZone = false;
      revisionVersionCounter = 0;
      currentStageContext = 1;
    }

    currentBucket.endSlide = slideNum;

    const isShellSummary = fullText.includes("쉘 작업 노트");
    if (isShellSummary) {
      currentBucket.hasClosedCycle = true;
    }

    // ✨ 수정 요청 시작점 감지 ('셋업에 대해서_..._수정' 이 먼저 나오고 다음 장에 '셋업 작업 노트_..._수정'이 연속으로 나와도 같은 수정 차수로 묶음)
    if (revisionHeaderLine) {
      const isAboutSetupLine = /^\*+\s*셋업에\s*대해서/i.test(revisionHeaderLine);
      const isWorkNoteLine = /^\*+\s*셋업\s*작업\s*노트/i.test(revisionHeaderLine);

      if (!inRevisionZone) {
        inRevisionZone = true;
        revisionVersionCounter += 1;
      } else if (isAboutSetupLine) {
        // 이미 1차 수정이 끝난 뒤 또 새로운 '**셋업에 대해서_수정'이 등장한 경우 (2차 수정)
        revisionVersionCounter += 1;
      } else if (isWorkNoteLine) {
        // '**셋업에 대해서_수정' 없이 바로 '**셋업 작업 노트_수정'으로 재수정이 들어온 경우 체크
        const alreadyHasSlideInCurrentRev = currentBucket.slides.some(
          (s) => s.revisionVersion === revisionVersionCounter
        );
        if (alreadyHasSlideInCurrentRev) {
          revisionVersionCounter += 1;
        }
      }

      const revDate =
        revisionHeaderLine.match(/(\d{6})[^\d\n\r]*수정/)?.[1] ||
        revisionHeaderLine.match(/수정[_-\s]*(\d{6})/)?.[1];
      if (revDate) currentBucket.revisionDateStr = revDate;
    }

    if (!currentBucket.dateStr) {
      const noteHeaderLine = plainLines.find((l) => /^\*+\s*셋업\s*(작업\s*노트|에\s*대해서)/i.test(l));
      const noteDate = noteHeaderLine?.match(/(\d{6})/)?.[1];
      if (noteDate) currentBucket.dateStr = noteDate;
    }

    const explicitStageMatch =
      fullText.match(/Stage\s*(\d+)\s*:/i) ||
      fullText.match(/\bStage\s*(\d+)\b/i) ||
      fullText.match(/timeline\s*[_-]?\s*Stage\s*(\d+)/i) ||
      fullText.match(/timeline\s*\[(\d+)\]/i) ||
      fullText.match(/\b(\d+)\s*-\s*\d+\s*step/i);
    if (explicitStageMatch) {
      currentStageContext = parseInt(explicitStageMatch[1], 10);
    }

    const stageSummaryMatch = fullText.match(/(Stage\s*\d+\s*:\s*[^:\n\r]+단계)/i);
    if (stageSummaryMatch) {
      const cleanSummary = stageSummaryMatch[1].replace(/\s+/g, " ").trim();
      if (!currentBucket.stepSummaries.includes(cleanSummary)) {
        currentBucket.stepSummaries.push(cleanSummary);
      }
    }

    // 십자선(┼) 사분면 계산
    const hLines = lineItems.filter((l) => l.isHorizontal);
    const vLines = lineItems.filter((l) => l.isVertical);
    const consumedTextIndices = new Set<number>();
    const crossBlocks: { y: number; text: string }[] = [];

    for (const hl of hLines) {
      const hY = hl.y + hl.h / 2;
      const hLeft = hl.x;
      const hRight = hl.x + hl.w;

      const matchingV = vLines.find((vl) => {
        const vX = vl.x + vl.w / 2;
        return vX >= hLeft - 60000 && vX <= hRight + 60000 && hY >= vl.y - 60000 && hY <= vl.y + vl.h + 60000;
      });
      if (!matchingV) continue;

      const crossX = matchingV.x + matchingV.w / 2;
      const crossY = hY;
      const boundLeft = Math.min(hLeft, crossX - 650000) - 150000;
      const boundRight = Math.max(hRight, crossX + 650000) + 150000;
      const boundTop = Math.min(matchingV.y, crossY - 400000) - 100000;
      const boundBottom = Math.max(matchingV.y + matchingV.h, crossY + 400000) + 100000;

      let ur = "", ul = "", lr = "", ll = "";
      const inlineNotes: string[] = [];

      textItems.forEach((ti, idx) => {
        if (ti.cx < boundLeft || ti.cx > boundRight || ti.cy < boundTop || ti.cy > boundBottom) return;

        const isPureDigits = /^[1-8A-Ea-e\s,|]+$/.test(ti.rawDigits);
        const inlineMatch = !isPureDigits ? ti.rawDigits.match(/^([1-8A-Ea-e\s]+)\(([^)]+)\)$/) : null;

        if (!isPureDigits && !inlineMatch) return;

        consumedTextIndices.add(idx);
        const digitPart = inlineMatch ? inlineMatch[1].trim() : ti.rawDigits;

        const spansAcrossVertical = ti.x < crossX - 20000 && ti.x + ti.w > crossX + 20000;
        if (spansAcrossVertical && /\s+|\|/.test(digitPart.trim()) && !inlineMatch) {
          const parts = digitPart.trim().split(/\s*\|\s*|\s{2,}|\s+/);
          if (parts.length === 2) {
            if (ti.cy <= crossY) {
              ur += " " + parts[0];
              ul += " " + parts[1];
            } else {
              lr += " " + parts[0];
              ll += " " + parts[1];
            }
            return;
          }
        }

        let quadPrefix = 1;
        if (ti.cy <= crossY) {
          if (ti.cx <= crossX) {
            ur += " " + digitPart;
            quadPrefix = 1;
          } else {
            ul += " " + digitPart;
            quadPrefix = 2;
          }
        } else {
          if (ti.cx <= crossX) {
            lr += " " + digitPart;
            quadPrefix = 4;
          } else {
            ll += " " + digitPart;
            quadPrefix = 3;
          }
        }

        if (inlineMatch) {
          const fdiList = (digitPart.match(/[1-8]/g) || []).map((d) => `${quadPrefix}${d}`);
          inlineNotes.push(`${fdiList.join(",")}번 치아 괄호메모=(${inlineMatch[2].trim()})`);
        }
      });

      const fdiInfo = convertQuadrantsToFDI(ur.trim(), ul.trim(), lr.trim(), ll.trim());
      if (fdiInfo.all.length > 0) {
        const extraInline = inlineNotes.length > 0 ? ` | 인라인조건: [${inlineNotes.join(" / ")}]` : "";
        crossBlocks.push({
          y: crossY,
          text: `[치식십자선 x=${Math.round(crossX / 10000)}, 중앙Y=${Math.round(crossY / 10000)}] 상악치아(UR+UL)=${JSON.stringify(fdiInfo.upper)}, 하악치아(LR+LL)=${JSON.stringify(fdiInfo.lower)}, 전체=${JSON.stringify(fdiInfo.all)} (상악줄Y≈${Math.round((crossY - 100000) / 10000)}, 중앙Y=${Math.round(crossY / 10000)}, 하악줄Y≈${Math.round((crossY + 100000) / 10000)})${extraInline}`,
        });
      }
    }

    const combinedBlocks: { y: number; text: string }[] = [...tableBlocks, ...crossBlocks];
    textItems.forEach((ti, idx) => {
      if (consumedTextIndices.has(idx)) return;
      combinedBlocks.push({
        y: ti.y,
        text: `[TEXT x=${Math.round(ti.x / 10000)}, y=${Math.round(ti.cy / 10000)}] ${ti.text}`,
      });
    });
    combinedBlocks.sort((a, b) => a.y - b.y);
    const annotatedElements = combinedBlocks.map((b) => b.text);

    const isVisualComparisonSlide =
      (fullText.includes("반투명 하늘색") && fullText.includes("종료")) ||
      fullText.includes("동영상 캡쳐") ||
      /^\*+\s*동영상/m.test(fullText);
    const isScanOrMovementTable =
      (!isShellSummary && fullText.includes("스캔상태")) ||
      fullText.includes("치아 이동량") ||
      fullText.includes("총이동량") ||
      fullText.includes("Bumping양") ||
      fullText.includes("확인 노트") ||
      /occlusal/i.test(fullText);
    const isIPRSlide = /\bIPR\b/i.test(fullText) && !fullText.includes("뒷장에") && !fullText.includes("없음");

    const isTimelineSlide =
      /Setup and Staging timeline/i.test(fullText) ||
      fullText.includes("스테이징 타임라인");

    const isSetupOrAT =
      !isShellSummary &&
      !isVisualComparisonSlide &&
      !isScanOrMovementTable &&
      !isIPRSlide &&
      !isTimelineSlide &&
      (fullText.includes("셋업 작업 노트") || /\bAT\b/.test(fullText));

    // ✨ Work Summary 1번 슬라이드에는 오직 '쉘 작업 노트'만 렌더링! (없으면 아예 비워둠)
    if (isShellSummary) {
      const picDataMap: Record<string, string> = {};
      for (const pic of picItems) {
        const mediaPath = relMap[pic.embedId];
        if (!mediaPath || !zip.file(mediaPath)) continue;
        const extName = mediaPath.split(".").pop()?.toLowerCase() || "png";
        if (!["png", "jpg", "jpeg", "webp", "bmp"].includes(extName)) continue;
        const base64Raw = await zip.file(mediaPath)!.async("base64");
        const mime = extName === "jpg" ? "image/jpeg" : `image/${extName}`;
        picDataMap[pic.embedId] = `data:${mime};base64,${base64Raw}`;
      }

      const fullSlideUrl = await renderFullSlideImage(
        slideWidthEmu,
        slideHeightEmu,
        picItems,
        picDataMap,
        overlayShapes,
        tableRenderItems,
        paragraphRenderItems
      );

      const summaryItem = {
        slideNumber: slideNum,
        stageNum: currentStageContext,
        kind: "shell" as const,
        label: `${slideNum}p 쉘 작업 노트${currentStageContext ? ` (Stage ${currentStageContext})` : ""}`,
        url: fullSlideUrl,
        isRevision: inRevisionZone,
      };
      currentBucket.summarySlides.push(summaryItem);
      allSummarySlides.push(summaryItem);
    }

    if (!isSetupOrAT && !isTimelineSlide && fullText.trim().length > 80) {
      continue;
    }

    const compositedImages: string[] = [];
    for (const pic of picItems) {
      const mediaPath = relMap[pic.embedId];
      if (!mediaPath || !zip.file(mediaPath)) continue;
      const extName = mediaPath.split(".").pop()?.toLowerCase() || "png";
      if (!["png", "jpg", "jpeg", "webp", "bmp"].includes(extName)) continue;
      if (pic.w > 0 && pic.w < slideWidthEmu * 0.12) continue;

      const base64Raw = await zip.file(mediaPath)!.async("base64");
      const mime = extName === "jpg" ? "image/jpeg" : `image/${extName}`;
      const dataUrl = `data:${mime};base64,${base64Raw}`;

      const overlapping = overlayShapes.filter((sh) => {
        if (pic.w <= 0 || pic.h <= 0) return false;
        return (
          sh.x + sh.w >= pic.x &&
          sh.x <= pic.x + pic.w &&
          sh.y + sh.h >= pic.y &&
          sh.y <= pic.y + pic.h
        );
      });

      const mergedUrl = await compositeImageWithShapes(dataUrl, pic, overlapping);
      compositedImages.push(mergedUrl);
    }

    if (isSetupOrAT) {
      if (currentBucket.slides.length === 0 && currentBucket.kind === "initial") {
        currentBucket.startSlide = slideNum;
      }
      if (inRevisionZone) currentBucket.hasRevisionSlides = true;
      const extracted: ExtractedSlide = {
        slideNumber: slideNum,
        stageNum: currentStageContext,
        isRevision: inRevisionZone,
        revisionVersion: revisionVersionCounter,
        rawText: fullText,
        annotatedElements,
        compositedImages,
      };
      currentBucket.slides.push(extracted);
      allTargetSlides.push(extracted);
    } else if (isTimelineSlide && compositedImages.length > 0) {
      const tl: PptxTimelineSlide = {
        slideNumber: slideNum,
        stageNum: currentStageContext,
        isRevision: inRevisionZone,
        revisionVersion: revisionVersionCounter,
        url: compositedImages[0],
      };
      currentBucket.timelineImages.push(tl);
      allTimelineSlides.push(tl);
    } else if (!isShellSummary && !isScanOrMovementTable && !isVisualComparisonSlide && compositedImages.length > 0) {
      for (const imgUrl of compositedImages) {
        const score = await detectTimelineGraphScore(imgUrl);
        if (score > 0) {
          const tl: PptxTimelineSlide = {
            slideNumber: slideNum,
            stageNum: currentStageContext,
            isRevision: inRevisionZone,
            revisionVersion: revisionVersionCounter,
            url: imgUrl,
          };
          currentBucket.timelineImages.push(tl);
          allTimelineSlides.push(tl);
        }
      }
    }
  }

  const episodes: PptxEpisode[] = [];
  let refineCounter = 0;

buckets.forEach((b, idx) => {
    if (b.slides.length === 0 && b.timelineImages.length === 0 && b.summarySlides.length === 0) return;

    if (b.kind !== "initial") refineCounter++;

    // ✨ 수정본이 여러 번 들어와도 가장 마지막(최신) 수정본 차수(maxRev)의 슬라이드만 추출!
    const maxSlideRev = b.slides.reduce((max, s) => Math.max(max, s.revisionVersion || 0), 0);
    const hasActualRevisionNote = maxSlideRev > 0;
    const effectiveSlides = hasActualRevisionNote
      ? b.slides.filter((s) => s.revisionVersion === maxSlideRev)
      : b.slides;

    const maxTimelineRev = b.timelineImages.reduce((max, t) => Math.max(max, t.revisionVersion || 0), 0);
    const effectiveTimelines =
      hasActualRevisionNote && maxTimelineRev > 0
        ? b.timelineImages.filter((t) => t.revisionVersion === maxTimelineRev)
        : b.timelineImages;

    // ✨ 오직 '쉘 작업 노트'만 1번 슬라이드 후보로 제공 (여러 장이면 가장 뒤쪽 최신 장을 맨 앞으로)
    const orderedSummaries = b.summarySlides
      .filter((s) => s.kind === "shell")
      .slice()
      .reverse();
      
    const stageSet = new Set<number>();
    effectiveSlides.forEach((s) => {
      if (s.stageNum) stageSet.add(s.stageNum);
    });
    effectiveTimelines.forEach((t) => {
      if (t.stageNum) stageSet.add(t.stageNum);
    });
    const stages = stageSet.size > 0 ? Array.from(stageSet).sort((a, c) => a - c) : [1];

    let dateBadge = b.dateStr ? ` (${b.dateStr})` : "";
    if (hasActualRevisionNote) {
      dateBadge = b.revisionDateStr
        ? ` (${b.dateStr ? b.dateStr + " → " : ""}수정본 ${b.revisionDateStr})`
        : ` (수정본 적용)`;
    }

    const prefixLabel =
      b.kind === "initial"
        ? "초진 셋업"
        : `${refineCounter}차 ${b.headerLabel}`;

    episodes.push({
      id: `ep-${idx}-${b.startSlide}`,
      title: `${prefixLabel}${dateBadge}`,
      kind: b.kind,
      dateStr: b.revisionDateStr || b.dateStr,
      startSlide: b.startSlide,
      endSlide: b.endSlide,
      slideRange: `${b.startSlide}p ~ ${b.endSlide}p`,
      stages,
      stepSummary: b.stepSummaries.join(" / ") || `Stage ${stages.join(", ")}`,
      targetSlides: effectiveSlides,
      timelineImages: effectiveTimelines,
      summarySlides: orderedSummaries,
    });
  });

  return {
    totalSlideCount: slideFiles.length,
    episodes,
    allTargetSlides,
    allTimelineSlides,
    allSummarySlides,
  };
}

// ✨ 슬라이드 한 장 전체(배경 + 사진 + 도형 + 표 + 텍스트)를 고해상도 이미지로 렌더링하는 함수
async function renderFullSlideImage(
  slideW: number,
  slideH: number,
  pics: PicItem[],
  picDataMap: Record<string, string>,
  shapes: OverlayShape[],
  tables: TableRenderItem[],
  paragraphs: ParagraphRenderItem[]
): Promise<string> {
  const targetW = 1600;
  const targetH = Math.round((slideH / slideW) * targetW);
  const scaleX = targetW / slideW;
  const scaleY = targetH / slideH;

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, targetW, targetH);

  // 1. 슬라이드 내 모든 이미지 그리기
  for (const pic of pics) {
    const src = picDataMap[pic.embedId];
    if (!src) continue;
    await new Promise<void>((resolve) => {
      const img = new Image();
      img.onload = () => {
        const sx = Math.max(0, pic.cropL * img.width);
        const sy = Math.max(0, pic.cropT * img.height);
        const sw = Math.max(1, (1 - pic.cropL - pic.cropR) * img.width);
        const sh = Math.max(1, (1 - pic.cropT - pic.cropB) * img.height);
        ctx.drawImage(img, sx, sy, sw, sh, pic.x * scaleX, pic.y * scaleY, pic.w * scaleX, pic.h * scaleY);
        resolve();
      };
      img.onerror = () => resolve();
      img.src = src;
    });
  }

  // 2. 도형 및 십자선(┼) 그리기
  for (const shape of shapes) {
    const rx = shape.x * scaleX;
    const ry = shape.y * scaleY;
    const rw = shape.w * scaleX;
    const rh = shape.h * scaleY;
    const cx = rx + rw / 2;
    const cy = ry + rh / 2;

    ctx.save();
    ctx.translate(cx, cy);
    if (shape.rotRad) ctx.rotate(shape.rotRad);

    ctx.beginPath();
    if (shape.type === "ellipse") {
      ctx.ellipse(0, 0, Math.max(1, Math.abs(rw / 2)), Math.max(1, Math.abs(rh / 2)), 0, 0, Math.PI * 2);
    } else if (shape.type === "line" || shape.type === "straightConnector1") {
      const x1 = shape.flipH ? rw / 2 : -rw / 2;
      const y1 = shape.flipV ? rh / 2 : -rh / 2;
      const x2 = shape.flipH ? -rw / 2 : rw / 2;
      const y2 = shape.flipV ? -rh / 2 : rh / 2;
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    } else {
      ctx.rect(-rw / 2, -rh / 2, rw, rh);
    }

    if (shape.fillColor) {
      ctx.fillStyle = shape.fillColor;
      ctx.fill();
    }
    if (shape.strokeColor) {
      ctx.strokeStyle = shape.strokeColor;
      ctx.lineWidth = Math.max(2, shape.strokeWidthEmu * scaleX);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 3. 표(Table) 그리기
  for (const tbl of tables) {
    const rowCount = tbl.cells.length;
    if (rowCount === 0) continue;
    const colCount = Math.max(...tbl.cells.map((r) => r.length), 1);
    const cellW = (tbl.w * scaleX) / colCount;
    const cellH = (tbl.h * scaleY) / rowCount;
    const startX = tbl.x * scaleX;
    const startY = tbl.y * scaleY;

    for (let r = 0; r < rowCount; r++) {
      for (let c = 0; c < tbl.cells[r].length; c++) {
        const cell = tbl.cells[r][c];
        const cx = startX + c * cellW;
        const cy = startY + r * cellH;

        if (cell.bgHex) {
          ctx.fillStyle = cell.bgHex;
          ctx.fillRect(cx, cy, cellW, cellH);
        }
        ctx.strokeStyle = "#334155";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(cx, cy, cellW, cellH);

        if (cell.text) {
          ctx.fillStyle = cell.isRed ? "#DC2626" : "#0F172A";
          const fontPx = Math.max(12, Math.min(22, Math.round(cellH * 0.42)));
          ctx.font = `${cell.isRed ? "800" : "600"} ${fontPx}px sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(cell.text, cx + cellW / 2, cy + cellH / 2);
        }
      }
    }
  }

  // 4. 텍스트 문단 그리기
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const ptToPx = (targetW / 960) * 1.33;
  for (const p of paragraphs) {
    let curX = p.x * scaleX;
    const curY = p.y * scaleY;
    for (const run of p.runs) {
      const px = Math.round(run.fontSizePt * ptToPx);
      ctx.font = `${run.bold ? "800" : "600"} ${px}px "Malgun Gothic", sans-serif`;
      ctx.fillStyle = run.colorHex;
      ctx.fillText(run.text, curX, curY);
      curX += ctx.measureText(run.text).width;
    }
  }

  return canvas.toDataURL("image/jpeg", 0.88);
}

function convertQuadrantsToFDI(ur: string, ul: string, lr: string, ll: string) {
  const mapDigits = (str: string, prefixNum: number, deciduousPrefix: number): string[] => {
    const tokens = str.match(/[1-8A-Ea-e]/g) || [];
    return tokens.map((ch) => {
      if (/[1-8]/.test(ch)) return `${prefixNum}${ch}`;
      const idx = ch.toUpperCase().charCodeAt(0) - 64;
      return `${deciduousPrefix}${idx}`;
    });
  };

  const upper = [...mapDigits(ur, 1, 5), ...mapDigits(ul, 2, 6)];
  const lower = [...mapDigits(lr, 4, 8), ...mapDigits(ll, 3, 7)];
  return { upper, lower, all: [...upper, ...lower] };
}

async function detectTimelineGraphScore(dataUrl: string): Promise<number> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      if (img.width < 450 || img.height < 250) return resolve(0);
      const canvas = document.createElement("canvas");
      const w = 200;
      const h = 150;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve(0);

      ctx.drawImage(img, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      const totalPixels = w * h;

      let whitePixels = 0;
      let greenBarPixels = 0;
      let pinkGumPixels = 0;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > 235 && g > 235 && b > 235) whitePixels++;
        if (g > 110 && g > r + 25 && g > b + 15) greenBarPixels++;
        if (r > 130 && r > g + 25 && r > b && b < 150) pinkGumPixels++;
      }

      const whiteRatio = whitePixels / totalPixels;
      const greenRatio = greenBarPixels / totalPixels;
      const gumRatio = pinkGumPixels / totalPixels;

      if (gumRatio > 0.08 || whiteRatio < 0.45 || greenBarPixels < 25) return resolve(0);
      resolve(greenRatio * 1000 + whiteRatio * 10);
    };
    img.onerror = () => resolve(0);
    img.src = dataUrl;
  });
}

async function compositeImageWithShapes(
  imgSrc: string,
  pic: PicItem,
  shapes: OverlayShape[]
): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const sx = Math.max(0, pic.cropL * img.width);
      const sy = Math.max(0, pic.cropT * img.height);
      const sw = Math.max(1, (1 - pic.cropL - pic.cropR) * img.width);
      const sh = Math.max(1, (1 - pic.cropT - pic.cropB) * img.height);

      const targetWidth = Math.min(1400, Math.max(600, Math.round(sw)));
      const aspect = pic.h > 0 && pic.w > 0 ? pic.h / pic.w : sh / sw;
      const targetHeight = Math.round(targetWidth * aspect);

      const canvas = document.createElement("canvas");
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve(imgSrc);

      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetWidth, targetHeight);

      if (shapes.length === 0 || pic.w <= 0 || pic.h <= 0) {
        return resolve(canvas.toDataURL("image/png"));
      }

      const scaleX = targetWidth / pic.w;
      const scaleY = targetHeight / pic.h;

      for (const shape of shapes) {
        const rx = (shape.x - pic.x) * scaleX;
        const ry = (shape.y - pic.y) * scaleY;
        const rw = shape.w * scaleX;
        const rh = shape.h * scaleY;
        const cx = rx + rw / 2;
        const cy = ry + rh / 2;

        ctx.save();
        ctx.translate(cx, cy);
        if (shape.rotRad) ctx.rotate(shape.rotRad);

        ctx.beginPath();
        if (shape.type === "ellipse") {
          ctx.ellipse(0, 0, Math.max(1, Math.abs(rw / 2)), Math.max(1, Math.abs(rh / 2)), 0, 0, Math.PI * 2);
        } else if (shape.type === "line" || shape.type === "straightConnector1") {
          const x1 = shape.flipH ? rw / 2 : -rw / 2;
          const y1 = shape.flipV ? rh / 2 : -rh / 2;
          const x2 = shape.flipH ? -rw / 2 : rw / 2;
          const y2 = shape.flipV ? -rh / 2 : rh / 2;
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
        } else {
          ctx.rect(-rw / 2, -rh / 2, rw, rh);
        }

        if (shape.fillColor) {
          ctx.fillStyle = shape.fillColor;
          ctx.fill();
        }
        if (shape.strokeColor) {
          ctx.strokeStyle = shape.strokeColor;
          ctx.lineWidth = Math.max(2.5, shape.strokeWidthEmu * scaleX);
          ctx.stroke();
        }
        ctx.restore();
      }

      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => resolve(imgSrc);
    img.src = imgSrc;
  });
}