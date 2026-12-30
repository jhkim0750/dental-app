// src/lib/pptx-extractor.ts
import JSZip from "jszip";

export interface ExtractedSlide {
  slideNumber: number;
  stageNum: number | null;
  isRevision: boolean;
  revisionVersion: number; // 0: 원본, 1: 1차수정 세트, 2: 2차수정 세트...
  rawText: string;
  annotatedElements: string[];
  compositedImages: string[];
}

export interface PptxTimelineSlide {
  slideNumber: number;
  stageNum: number | null;
  isRevision: boolean;
  revisionVersion: number;
  url: string;
}

export interface PptxSummarySlide {
  slideNumber: number;
  stageNum: number | null;
  kind: "shell" | "setup";
  label: string;
  url: string;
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
  summarySlides: PptxSummarySlide[];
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

interface VisualLineItem {
  raw: string;        // 앞뒤 공백을 보존한 원본 줄 문자열
  formatted: string;  // [RED:...] 태그가 포함된 문자열
  x: number;          // 정렬 및 여백(lIns)이 반영된 실제 텍스트 시작 X좌표 (EMU)
  y: number;          // 줄 상단 Y좌표 (EMU)
  cy: number;         // 줄 수직 중앙 Y좌표 (EMU)
  fontSizePt: number; // 실제 적용 폰트 크기 (pt)
}

interface LineItem {
  x: number;
  y: number;
  w: number;
  h: number;
  isHorizontal: boolean;
  isVertical: boolean;
}

interface CrossCandidate {
  cx: number;
  cy: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  ur: string[];
  ul: string[];
  lr: string[];
  ll: string[];
  inlineNotes: string[];
  upperYs: number[];
  lowerYs: number[];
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

/**
 * 파워포인트 기본 한글 폰트(맑은 고딕 기준) 글자 단위 폭(EMU) 정밀 추정
 * 1 pt = 12,700 EMU
 */
function measureTextWidthEmu(str: string, fontSizePt: number): number {
  const em = fontSizePt * 12700;
  let total = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    if (ch === " ") {
      total += em * 0.352;
    } else if (ch === "\t") {
      total += em * 0.352 * 4;
    } else if (
      ch === "\u3000" ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0x3130 && code <= 0x318f) ||
      (code >= 0x4e00 && code <= 0x9fff)
    ) {
      total += em * 1.0;
    } else if (code >= 0x30 && code <= 0x39) {
      total += em * 0.554; // 숫자 0-9
    } else if ("^/:.,()-~|+*".includes(ch)) {
      total += em * 0.38;
    } else if (code >= 0x41 && code <= 0x5a) {
      total += em * 0.65; // 영문 대문자
    } else if (code >= 0x61 && code <= 0x7a) {
      total += em * 0.53; // 영문 소문자
    } else {
      total += em * 0.55;
    }
  }
  return total;
}

/**
 * "3^2" 또는 "2^3" 처럼 치아 사이(^) 표기일 때 뒤쪽 큰 번호 하나만 반환
 */
function resolveSingleToothChar(token: string): string {
  if (token.includes("^")) {
    const parts = token
      .split("^")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return parts.reduce((best, cur) => {
        const bVal = /\d/.test(best) ? parseInt(best, 10) : best.toUpperCase().charCodeAt(0);
        const cVal = /\d/.test(cur) ? parseInt(cur, 10) : cur.toUpperCase().charCodeAt(0);
        return cVal > bVal ? cur : best;
      });
    }
  }
  return token.trim();
}

function convertQuadrantTokensToFDI(
  urTokens: string[],
  ulTokens: string[],
  lrTokens: string[],
  llTokens: string[]
) {
  const mapList = (list: string[], permPrefix: number, decPrefix: number): string[] => {
    const result: string[] = [];
    for (const rawTok of list) {
      const ch = resolveSingleToothChar(rawTok);
      let fdi = "";
      if (/^[1-8]$/.test(ch)) {
        fdi = `${permPrefix}${ch}`;
      } else if (/^[A-Ea-e]$/.test(ch)) {
        const idx = ch.toUpperCase().charCodeAt(0) - 64;
        fdi = `${decPrefix}${idx}`;
      }
      if (fdi && !result.includes(fdi)) {
        result.push(fdi);
      }
    }
    return result;
  };

  const upper = [...mapList(urTokens, 1, 5), ...mapList(ulTokens, 2, 6)];
  const lower = [...mapList(lrTokens, 4, 8), ...mapList(llTokens, 3, 7)];
  return { upper, lower, all: [...upper, ...lower] };
}

function extractTokensFromCellString(str: string): string[] {
  const matches = str.match(/[1-8A-Ea-e](?:\s*\^\s*[1-8A-Ea-e])?/g) || [];
  return matches.map((m) => resolveSingleToothChar(m));
}

export async function extractPptxScanResult(file: File): Promise<PptxScanResult> {
  const zip = await JSZip.loadAsync(file);
  const parser = new DOMParser();
  const themeMap = await loadThemeColors(zip, parser);

  let slideWidthEmu = 12192000;
  let slideHeightEmu = 6858000;
  let defaultFontSzHundredths = 1800; // PPT 기본 텍스트 상자 크기 18pt

  if (zip.file("ppt/presentation.xml")) {
    const presStr = await zip.file("ppt/presentation.xml")!.async("string");
    const presDoc = parser.parseFromString(presStr, "application/xml");
    const sldSz = findFirstDescendant(presDoc.documentElement, "sldSz");
    if (sldSz) {
      slideWidthEmu = parseInt(sldSz.getAttribute("cx") || "12192000", 10);
      slideHeightEmu = parseInt(sldSz.getAttribute("cy") || "6858000", 10);
    }
    const defaultTextStyle = findFirstDescendant(presDoc.documentElement, "defaultTextStyle");
    if (defaultTextStyle) {
      const lvl1pPr = findFirstDescendant(defaultTextStyle, "lvl1pPr");
      const defRPr = lvl1pPr ? findFirstDescendant(lvl1pPr, "defRPr") : findFirstDescendant(defaultTextStyle, "defRPr");
      const szAttr = defRPr?.getAttribute("sz");
      if (szAttr) {
        defaultFontSzHundredths = parseInt(szAttr, 10) || 1800;
      }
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
  let revisionVersionCounter = 0;
  let currentRevisionTag = "";
  let hasClosedCurrentRevNotes = false;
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

    const visualLines: VisualLineItem[] = [];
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
            const bodyPr = findDirectChild(txBody, "bodyPr");
            const lIns = parseInt(bodyPr?.getAttribute("lIns") || "91440", 10);
            const rIns = parseInt(bodyPr?.getAttribute("rIns") || "91440", 10);
            const tIns = parseInt(bodyPr?.getAttribute("tIns") || "45720", 10);
            const bIns = parseInt(bodyPr?.getAttribute("bIns") || "45720", 10);
            const anchor = bodyPr?.getAttribute("anchor") || "t";

            interface RawBoxLine {
              raw: string;
              formatted: string;
              szHundredths: number;
              algn: string;
              runs: TextRunItem[];
            }

            const boxLines: RawBoxLine[] = [];
            const paragraphs = Array.from(txBody.children).filter((c) => getLocalTag(c) === "p");

            for (const p of paragraphs) {
              const pPr = findDirectChild(p, "pPr");
              const algn = pPr?.getAttribute("algn") || "l";
              const pDefRPr = pPr ? findDirectChild(pPr, "defRPr") : null;
              const endParaRPr = findDirectChild(p, "endParaRPr");
              const baseSz =
                parseInt(
                  pDefRPr?.getAttribute("sz") ||
                    endParaRPr?.getAttribute("sz") ||
                    String(defaultFontSzHundredths),
                  10
                ) || defaultFontSzHundredths;

              let curRaw = "";
              let curFormatted = "";
              let curSz = baseSz;
              let curRuns: TextRunItem[] = [];

              for (let ci = 0; ci < p.children.length; ci++) {
                const child = p.children[ci];
                const cTag = getLocalTag(child);

                if (cTag === "r" || cTag === "fld") {
                  const tNode = findDirectChild(child, "t");
                  const t = tNode?.textContent || "";
                  if (!t) continue;

                  const rPr = findDirectChild(child, "rPr");
                  const szAttr = rPr?.getAttribute("sz");
                  if (szAttr) curSz = parseInt(szAttr, 10) || curSz;

                  const solidFill = rPr ? findDirectChild(rPr, "solidFill") : null;
                  const hex = extractColorHex(solidFill, themeMap);
                  const bold = rPr?.getAttribute("b") === "1";

                  curRaw += t;
                  curFormatted += isRedColor(hex) ? `[RED:${t}]` : t;
                  curRuns.push({
                    text: t,
                    colorHex: hex ? `#${hex}` : "#111827",
                    bold,
                    fontSizePt: Math.max(9, Math.min(36, curSz / 100)),
                  });
                } else if (cTag === "br") {
                  // Shift+Enter 줄바꿈도 독립된 줄 슬롯으로 보존
                  boxLines.push({
                    raw: curRaw,
                    formatted: curFormatted,
                    szHundredths: curSz,
                    algn,
                    runs: curRuns,
                  });
                  curRaw = "";
                  curFormatted = "";
                  curRuns = [];
                }
              }

              // 빈 줄(엔터)도 Y좌표 계산을 위해 반드시 슬롯에 포함
              boxLines.push({
                raw: curRaw,
                formatted: curFormatted,
                szHundredths: curSz,
                algn,
                runs: curRuns,
              });
            }

            const vCount = Math.max(1, boxLines.length);
            const innerH = Math.max(0, h - (tIns + bIns) * tf.scaleY);
            const estLineH = innerH > 0 ? innerH / vCount : h / vCount;
            const avgFontPt =
              boxLines.reduce((acc, bl) => acc + bl.szHundredths / 100, 0) / vCount;
            const natLineH = avgFontPt * 12700 * 1.212;
            const actualLineH =
              anchor === "t" && estLineH > natLineH * 1.35 ? natLineH : estLineH;

            boxLines.forEach((bl, vIdx) => {
              if (!bl.raw.trim()) return;
              hasText = true;
              plainLines.push(bl.raw.trim());
              fullText += bl.raw.trim() + "\n";

              const fontSizePt = bl.szHundredths / 100;
              const rawWidthEmu = measureTextWidthEmu(bl.raw, fontSizePt);
              const innerW = Math.max(0, w - (lIns + rIns) * tf.scaleX);

              let startX = x + lIns * tf.scaleX;
              if (bl.algn === "ctr") {
                startX = x + lIns * tf.scaleX + Math.max(0, (innerW - rawWidthEmu) / 2);
              } else if (bl.algn === "r") {
                startX = x + w - rIns * tf.scaleX - rawWidthEmu;
              }

              const lineTopY = y + tIns * tf.scaleY + actualLineH * vIdx;
              const lineCenterY = lineTopY + actualLineH * 0.5;

              visualLines.push({
                raw: bl.raw,
                formatted: bl.formatted,
                x: startX,
                y: lineTopY,
                cy: lineCenterY,
                fontSizePt,
              });

              paragraphRenderItems.push({
                runs: bl.runs,
                x: startX,
                y: lineTopY,
                w,
                h: actualLineH,
              });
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
              rawMatrix.flat().some((c) => /^[1-8A-Ea-e\s^]+$/.test(c)) &&
              rawMatrix.flat().every((c) => c === "" || /^[1-8A-Ea-e\s^]+$/.test(c));

              if (is2x2ToothGrid) {
                const fdiTeeth = convertQuadrantTokensToFDI(
                  extractTokensFromCellString(rawMatrix[0][0]),
                  extractTokensFromCellString(rawMatrix[0][1]),
                  extractTokensFromCellString(rawMatrix[1][0]),
                  extractTokensFromCellString(rawMatrix[1][1])
                );
                tableBlocks.push({
                  y,
                  text: `[치식십자선(표) x=${Math.round(x / 10000)}, 중앙Y=${Math.round(y / 10000)}] 상악치아(UR+UL)=${JSON.stringify(fdiTeeth.upper)}, 하악치아(LR+LL)=${JSON.stringify(fdiTeeth.lower)}, 전체=${JSON.stringify(fdiTeeth.all)}`,
                });
              } else {
                // ✨ AT 표일 경우: U행↔위쪽 OUT행, L행↔아래쪽 OUT행을 열(Column) 인덱스로 직접 1:1 매칭
                const uRowIdx = rawMatrix.findIndex((r) => /^U$/i.test((r[0] || "").trim()));
                const lRowIdx = rawMatrix.findIndex((r) => /^L$/i.test((r[0] || "").trim()));
                let atDirectSummary = "";
  
                if (uRowIdx !== -1 && lRowIdx !== -1) {
                  const upperOutIdx =
                    uRowIdx > 0 && /^(OUT|제거|삭제)$/i.test((rawMatrix[uRowIdx - 1][0] || "").trim())
                      ? uRowIdx - 1
                      : -1;
                  const lowerOutIdx =
                    lRowIdx + 1 < rawMatrix.length &&
                    /^(OUT|제거|삭제)$/i.test((rawMatrix[lRowIdx + 1][0] || "").trim())
                      ? lRowIdx + 1
                      : -1;
  
                  const redTeeth: string[] = [];
                  const outDetails: string[] = [];
  
                  const scanArchRow = (toothRow: number, outRow: number) => {
                    const cells = renderCells[toothRow] || [];
                    for (let c = 1; c < cells.length; c++) {
                      const toothCell = cells[c];
                      const toothNum = (toothCell?.text || "").trim();
                      if (!toothNum || !toothCell?.isRed) continue;
  
                      redTeeth.push(toothNum);
                      if (outRow !== -1 && rawMatrix[outRow]?.[c]) {
                        const outVal = rawMatrix[outRow][c].trim();
                        if (outVal) {
                          outDetails.push(`${toothNum}번 OUT="${outVal}"`);
                        }
                      }
                    }
                  };
  
                  scanArchRow(uRowIdx, upperOutIdx);
                  scanArchRow(lRowIdx, lowerOutIdx);
  
                  if (redTeeth.length > 0) {
                    atDirectSummary = `\n[AT표 열매칭 확정] 빨간색 부착치아=${JSON.stringify(redTeeth)}${
                      outDetails.length > 0 ? `, 치아별 OUT행 기록=[${outDetails.join(", ")}]` : ""
                    }`;
                  }
                }
  
                const tableLines = matrix.map((r) => `| ${r.join(" | ")} |`);
                tableBlocks.push({
                  y,
                  text: `[TABLE y=${Math.round(y / 10000)}]\n${tableLines.join("\n")}${atDirectSummary}`,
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

    // 1. 리파인먼트 / RESETUP / Retreatment 새 구간 감지
    const resetupLine = plainLines.find((l) =>
      /^(\*+\s*)?(RESETUP|Re-setup|리셋업|Retreatment|리트릿먼트)(\s*(의뢰|요청))?\s*([_:\-\s]+\d{4,8}|[_:\-]\s*|\s*$)/i.test(l)
    );
    const refineLine = plainLines.find((l) =>
      /^(\*+\s*)?(\d+\s*차\s*)?(리파인먼트|리파인|Refinement)(\s*(의뢰|요청))?\s*([_:\-\s]+\d{4,8}|[_:\-]\s*|\s*$)/i.test(l)
    );

    // 2. '**셋업에 대해서' 슬라이드는 완전히 무시 (수정 차수 트리거나 분석 대상에서 제외)
    const isAboutSetupSlide = plainLines.some((l) => /^\*+\s*셋업에\s*대해서/i.test(l));
    if (isAboutSetupSlide) {
      currentBucket.endSlide = slideNum;
      continue;
    }

    // 오직 '**셋업 작업 노트'의 수정 헤더만 수정 차수 판정에 사용
    const revisionHeaderLine = plainLines.find((l) =>
      /^\*+\s*셋업\s*작업\s*노트[^\n\r]*수정/i.test(l)
    );

    const isNewSetupAfterShellClose =
      !resetupLine &&
      !refineLine &&
      !revisionHeaderLine &&
      currentBucket.hasClosedCycle &&
      currentBucket.slides.length > 0 &&
      plainLines.some((l) => /^\*+\s*셋업\s*작업\s*노트/i.test(l));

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
      currentRevisionTag = "";
      hasClosedCurrentRevNotes = false;
      currentStageContext = 1;
    }

    currentBucket.endSlide = slideNum;

    const isShellSummary = fullText.includes("쉘 작업 노트");
    if (isShellSummary) {
      currentBucket.hasClosedCycle = true;
    }

    const isConfirmNoteSlide =
      fullText.includes("확인 노트") || /confirm\s*note/i.test(fullText);
    const isPostSetupMetricSlide =
      fullText.includes("치아 이동량") ||
      fullText.includes("총이동량") ||
      fullText.includes("Bumping양") ||
      /Setup and Staging timeline/i.test(fullText) ||
      fullText.includes("스테이징 타임라인");

    // 수정 작업 노트 세트 뒤에 이동량/타임라인/확인 노트가 나오면 현재 수정 노트 세트를 닫음
    if (inRevisionZone && (isConfirmNoteSlide || isPostSetupMetricSlide)) {
      hasClosedCurrentRevNotes = true;
    }

    // 수정본 세트 묶기: 연속된 같은 수정 세트의 [본문 + AT] 슬라이드는 동일한 revisionVersion 유지
    if (revisionHeaderLine) {
      const rawSuffix = revisionHeaderLine.replace(/^\*+\s*셋업\s*작업\s*노트/i, "");
      const normalizedTag = rawSuffix.replace(/[\s_-]+/g, "").toLowerCase();

      if (!inRevisionZone) {
        inRevisionZone = true;
        revisionVersionCounter = 1;
        currentRevisionTag = normalizedTag;
        hasClosedCurrentRevNotes = false;
      } else if (
        hasClosedCurrentRevNotes ||
        (normalizedTag && currentRevisionTag && normalizedTag !== currentRevisionTag)
      ) {
        revisionVersionCounter += 1;
        currentRevisionTag = normalizedTag || currentRevisionTag;
        hasClosedCurrentRevNotes = false;
      }

      const revDate =
        revisionHeaderLine.match(/(\d{6})[^\d\n\r]*수정/)?.[1] ||
        revisionHeaderLine.match(/수정[_-\s]*(\d{6})/)?.[1];
      if (revDate) currentBucket.revisionDateStr = revDate;
    }

    if (!currentBucket.dateStr) {
      const noteHeaderLine = plainLines.find((l) => /^\*+\s*셋업\s*작업\s*노트/i.test(l));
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

    // 3. 십자선(┼) 도형 병합 및 글자 단위 실제 좌표 사분면 매칭
    const hLines = lineItems.filter((l) => l.isHorizontal);
    const vLines = lineItems.filter((l) => l.isVertical);
    const crosses: CrossCandidate[] = [];

    for (const hl of hLines) {
      const hY = hl.y + hl.h / 2;
      const hLeft = hl.x;
      const hRight = hl.x + hl.w;

      // 세로선이 상/하 반쪽 2개로 쪼개진 그룹 도형도 모두 찾아 하나의 십자선으로 통합
      const matchingVs = vLines.filter((vl) => {
        const vX = vl.x + vl.w / 2;
        return (
          vX >= hLeft - 80000 &&
          vX <= hRight + 80000 &&
          hY >= vl.y - 80000 &&
          hY <= vl.y + vl.h + 80000
        );
      });
      if (matchingVs.length === 0) continue;

      const crossX =
        matchingVs.reduce((sum, vl) => sum + (vl.x + vl.w / 2), 0) / matchingVs.length;
      const crossY = hY;
      const vTop = Math.min(...matchingVs.map((vl) => vl.y));
      const vBottom = Math.max(...matchingVs.map((vl) => vl.y + vl.h));

      const isDuplicateCross = crosses.some(
        (c) => Math.abs(c.cx - crossX) < 50000 && Math.abs(c.cy - crossY) < 50000
      );
      if (!isDuplicateCross) {
        crosses.push({
          cx: crossX,
          cy: crossY,
          left: hLeft,
          right: hRight,
          top: vTop,
          bottom: vBottom,
          ur: [],
          ul: [],
          lr: [],
          ll: [],
          inlineNotes: [],
          upperYs: [],
          lowerYs: [],
        });
      }
    }

    const remainingTextBlocks: { y: number; text: string }[] = [];

    for (const vl of visualLines) {
      const s = vl.raw;
      const isHeaderOrStageLine = /^\s*(\*+|Stage\s*\d|\d+\.\s*Stage)/i.test(s);

      if (isHeaderOrStageLine || crosses.length === 0) {
        remainingTextBlocks.push({
          y: vl.y,
          text: `[TEXT x=${Math.round(vl.x / 10000)}, y=${Math.round(vl.cy / 10000)}] ${vl.formatted.trim()}`,
        });
        continue;
      }

      const consumedSpans: [number, number][] = [];
      const tokenRegex = /([1-8A-Ea-e](?:\s*\^\s*[1-8A-Ea-e])?)(?:\(([^)]+)\))?/g;
      let match: RegExpExecArray | null;

      while ((match = tokenRegex.exec(s)) !== null) {
        const fullMatchStr = match[0];
        const digitPart = match[1];
        const inlineParen = match[2];
        const startIdx = match.index;
        const endIdx = startIdx + fullMatchStr.length;

        const prevChar = startIdx > 0 ? s[startIdx - 1] : "";
        const nextChar = endIdx < s.length ? s[endIdx] : "";

        // 소수점(0.2), 분수(1/4), 스텝 범위(1:1~1:끝, 10-16), 치번 해시(#35) 등 제외
        if (prevChar && /[0-9A-Za-z가-힣./:~#^-]/.test(prevChar)) continue;
        if (nextChar && /[0-9A-Za-z가-힣./:%~^-]/.test(nextChar)) continue;

        const before = s.slice(0, startIdx);
        const after = s.slice(endIdx);

        if (/[:~-]\s*$/.test(before)) continue;
        if (/^\s*(단계|스텝|step|회|도|급|차|개월|주|일|번|인치|온스|mm)/i.test(after)) continue;

        const tokStartX = vl.x + measureTextWidthEmu(before, vl.fontSizePt);
        const tokWidth = measureTextWidthEmu(digitPart, vl.fontSizePt);
        const tokCx = tokStartX + tokWidth / 2;
        const tokCy = vl.cy;

        // 현재 토큰이 속한 가장 가까운 십자선 찾기
        let bestCross: CrossCandidate | null = null;
        let bestDist = Infinity;

        for (const c of crosses) {
          const padX = 220000;
          const maxVertDist = 320000;
          if (
            tokCx >= c.left - padX &&
            tokCx <= c.right + padX &&
            Math.abs(tokCy - c.cy) <= maxVertDist
          ) {
            const outX = Math.max(0, c.left - tokCx, tokCx - c.right);
            const dist = Math.abs(tokCy - c.cy) * 2 + outX;
            if (dist < bestDist) {
              bestDist = dist;
              bestCross = c;
            }
          }
        }

        if (!bestCross) continue;

        const resolvedDigit = resolveSingleToothChar(digitPart);
        let quadPrefix = 1;

        if (tokCy <= bestCross.cy) {
          bestCross.upperYs.push(tokCy);
          if (tokCx <= bestCross.cx) {
            bestCross.ur.push(resolvedDigit);
            quadPrefix = 1;
          } else {
            bestCross.ul.push(resolvedDigit);
            quadPrefix = 2;
          }
        } else {
          bestCross.lowerYs.push(tokCy);
          if (tokCx <= bestCross.cx) {
            bestCross.lr.push(resolvedDigit);
            quadPrefix = 4;
          } else {
            bestCross.ll.push(resolvedDigit);
            quadPrefix = 3;
          }
        }

        if (inlineParen) {
          bestCross.inlineNotes.push(
            `${quadPrefix}${resolvedDigit}번 치아 괄호메모=(${inlineParen.trim()})`
          );
        }

        consumedSpans.push([startIdx, endIdx]);
      }

      if (consumedSpans.length === 0) {
        remainingTextBlocks.push({
          y: vl.y,
          text: `[TEXT x=${Math.round(vl.x / 10000)}, y=${Math.round(vl.cy / 10000)}] ${vl.formatted.trim()}`,
        });
      } else {
        // 같은 십자선 안의 연속된 치식 숫자 구간들을 병합하고, 나머지 텍스트(명칭, 단계 메모 등)만 실제 X, Y 좌표로 보존
        const mergedSpans: [number, number][] = [[consumedSpans[0][0], consumedSpans[0][1]]];
        for (let k = 1; k < consumedSpans.length; k++) {
          const prevSpan = mergedSpans[mergedSpans.length - 1];
          const curSpan = consumedSpans[k];
          const gapStr = s.slice(prevSpan[1], curSpan[0]);
          if (/^[\s,|]*$/.test(gapStr)) {
            prevSpan[1] = curSpan[1];
          } else {
            mergedSpans.push([curSpan[0], curSpan[1]]);
          }
        }

        let cursor = 0;
        for (const [st, en] of mergedSpans) {
          const seg = s.slice(cursor, st);
          if (seg.trim()) {
            const leadingWsLen = seg.length - seg.trimStart().length;
            const segX = vl.x + measureTextWidthEmu(s.slice(0, cursor + leadingWsLen), vl.fontSizePt);
            remainingTextBlocks.push({
              y: vl.y,
              text: `[TEXT x=${Math.round(segX / 10000)}, y=${Math.round(vl.cy / 10000)}] ${seg.trim()}`,
            });
          }
          cursor = en;
        }

        const tail = s.slice(cursor);
        if (tail.trim()) {
          const leadingWsLen = tail.length - tail.trimStart().length;
          const segX = vl.x + measureTextWidthEmu(s.slice(0, cursor + leadingWsLen), vl.fontSizePt);
          remainingTextBlocks.push({
            y: vl.y,
            text: `[TEXT x=${Math.round(segX / 10000)}, y=${Math.round(vl.cy / 10000)}] ${tail.trim()}`,
          });
        }
      }
    }

    const crossBlocks: { y: number; text: string }[] = [];
    for (const c of crosses) {
      const fdiInfo = convertQuadrantTokensToFDI(c.ur, c.ul, c.lr, c.ll);
      if (fdiInfo.all.length > 0) {
        const upperLineY =
          c.upperYs.length > 0
            ? Math.round(c.upperYs.reduce((a, b) => a + b, 0) / c.upperYs.length / 10000)
            : Math.round((c.cy - 130000) / 10000);
        const lowerLineY =
          c.lowerYs.length > 0
            ? Math.round(c.lowerYs.reduce((a, b) => a + b, 0) / c.lowerYs.length / 10000)
            : Math.round((c.cy + 130000) / 10000);
        const extraInline =
          c.inlineNotes.length > 0 ? ` | 인라인조건: [${c.inlineNotes.join(" / ")}]` : "";

        crossBlocks.push({
          y: c.cy,
          text: `[치식십자선 x=${Math.round(c.cx / 10000)}, 중앙Y=${Math.round(c.cy / 10000)}] 상악치아(UR+UL)=${JSON.stringify(fdiInfo.upper)}, 하악치아(LR+LL)=${JSON.stringify(fdiInfo.lower)}, 전체=${JSON.stringify(fdiInfo.all)} (상악줄Y≈${upperLineY}, 중앙Y=${Math.round(c.cy / 10000)}, 하악줄Y≈${lowerLineY})${extraInline}`,
        });
      }
    }

    const combinedBlocks: { y: number; text: string }[] = [
      ...tableBlocks,
      ...crossBlocks,
      ...remainingTextBlocks,
    ];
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
      isConfirmNoteSlide ||
      /occlusal/i.test(fullText);
    const isIPRSlide =
      /\bIPR\b/i.test(fullText) && !fullText.includes("뒷장에") && !fullText.includes("없음");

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

    // Work Summary 1번 슬라이드용 '쉘 작업 노트' 전체 이미지 렌더링 (데이터 파싱에는 넣지 않음)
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
    } else if (
      !isShellSummary &&
      !isScanOrMovementTable &&
      !isVisualComparisonSlide &&
      compositedImages.length > 0
    ) {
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

    // 가장 마지막(최신) 수정 차수 세트의 슬라이드들만 통째로 사용 (이전 차수의 삭제된 부가력 잔존 방지)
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
      b.kind === "initial" ? "초진 셋업" : `${refineCounter}차 ${b.headerLabel}`;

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