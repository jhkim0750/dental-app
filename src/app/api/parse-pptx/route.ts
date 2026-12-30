// src/app/api/parse-pptx/route.ts
import { NextResponse } from "next/server";
import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

let cachedWorkingModel: string | null = null;

async function getCandidateFlashModels(): Promise<string[]> {
  // 이미 성공한 최신 모델이 있으면 목록 조회 없이 즉시 1순위로 사용
  const priorityDefaults = [
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.0-flash",
    "gemini-3-flash-preview",
  ];

  if (cachedWorkingModel) {
    return [
      cachedWorkingModel,
      ...priorityDefaults.filter((m) => m !== cachedWorkingModel),
    ];
  }

  try {
    const pager = await ai.models.list();
    const discovered: string[] = [];

    for await (const m of pager) {
      if (!m.name) continue;
      const cleanName = m.name.replace(/^models\//, "");

      const actions = (m as any).supportedActions || (m as any).supportedGenerationMethods || [];
      if (Array.isArray(actions) && actions.length > 0 && !actions.includes("generateContent")) {
        continue;
      }

      if (/omni|tts|image|embedding|aqa|vision|audio|veo|imagen|robotics|thinking|live/i.test(cleanName)) {
        continue;
      }

      // 구버전(1.5, 2.0, 2.5)은 제외하고 사용 가능한 최신 flash 모델만 수집
      if (cleanName.includes("flash") && !/gemini-(1\.5|2\.0|2\.5)/i.test(cleanName)) {
        discovered.push(cleanName);
      }
    }

    // 버전 숫자가 높은 최신 모델이 앞으로 오도록 정렬 (일반 flash 우선, lite 차선)
    discovered.sort((a, b) => {
      const verA = parseFloat(a.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] || "0");
      const verB = parseFloat(b.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] || "0");
      if (verA !== verB) return verB - verA;
      const aLite = a.includes("lite") ? 1 : 0;
      const bLite = b.includes("lite") ? 1 : 0;
      return aLite - bLite;
    });

    const ordered: string[] = [...discovered];
    for (const p of priorityDefaults) {
      if (!ordered.includes(p)) ordered.push(p);
    }

    if (ordered.length > 0) return ordered;
  } catch (e) {
    console.warn("모델 목록 조회 실패, 기본 최신 후보군 사용:", e);
  }

  return priorityDefaults;
}

export async function POST(req: Request) {
  try {
    const { slides } = await req.json();

    if (!Array.isArray(slides) || slides.length === 0) {
      return NextResponse.json({ result: [] });
    }

    const prompt = `
당신은 투명교정 셋업 작업 노트(PPTX 슬라이드 추출 데이터)를 분석하여 JSON 배열로 변환하는 전문 파서입니다.
입력 데이터에는 일반 텍스트([TEXT]), 이미 FDI 두 자리 치아번호로 정확히 계산된 치식 십자선([치식십자선]), 그리고 표([TABLE])가 Y좌표 순서대로 주어집니다.

### 핵심 분석 규칙
1. **상단의 일반 치아 이동 요약은 제외**:
   - "Stage 1 : ..." 바로 아래에 부가력 명칭(BOS, BC, BOT, MTA, vertical ridge 등) 없이 단순 이동 방향(": 전방이동", ": 후방이동/함입/배열", ": 순측이동/함입", ": 치근이동" 등)만 적힌 치식십자선은 부가력이 아니므로 추출하지 마세요.
   - 만약 슬라이드에 부가력도 없고 AT 표도 없다면("AT, IPR 없음" 등), 빈 배열 \`[]\`을 반환하세요.

2. **부가력 추출 (category는 반드시 "부가력")**:
   - 부가력 명칭(예: vertical ridge couple, Power ridge, Power ridge Couple, Vertical ridge, BOS, BC, BOT, BC/BOT, BC/MTA, MTA, ABP, PBB, Power chain, Bite Ramp 등)이 위줄이나 같은 줄 왼쪽(작은 x좌표)에 등장하면, 그에 연결된 모든 \`[치식십자선]\`과 오른쪽 단계 메모를 빠짐없이 추출하세요.
   - **치아 번호 신뢰 및 치간(^) 규칙**:
     * \`[치식십자선]\`에 적힌 \`상악치아(UR+UL)\`, \`하악치아(LR+LL)\`, \`전체\` 배열은 이미 도형 좌표를 정밀 계산한 FDI 치아번호(예: "31", "41", "13" 등)이므로 절대 임의로 번호(예: "11")로 바꾸지 말고 그대로 사용하세요!
     * \`3^2\` 또는 \`2^3\`처럼 치아 사이(\`^\`) 표기는 이미 큰 번호 하나(예: "13", "23", "43", "33")만 남도록 계산되어 있으니 작은 번호를 임의로 추가하지 마세요. (혹시 일반 텍스트에서 직접 치아 사이 \`^\` 표기를 읽어야 할 때도 반드시 두 숫자 중 큰 번호 하나만 추출하세요.)
   - **다중 십자선 및 옆 메모 매칭 규칙**:
     * 하나의 부가력 명칭(예: \`Vertical ridge couple\`) 아래에 \`[치식십자선]\`이 위아래로 2개 이상 연달아 나오면(예: 첫 번째 십자선 \`["31"]\` + 옆 메모 \`13단계-끝단계...\`, 두 번째 십자선 \`["41"]\` + 옆 메모 \`10단계-16단계...\`), **각각 별도의 부가력 객체로 모두 추출**하세요!
     * **[케이스 A: 상/하악 2줄 분리]** 하나의 \`[치식십자선]\`에 상악치아와 하악치아가 둘 다 있고, \`상악줄Y\` 부근의 오른쪽 메모와 \`하악줄Y\` 부근의 오른쪽 메모가 서로 다르게 2줄로 적혀 있는 경우:
       상악 객체 1개(\`teeth\`=상악치아, \`memo_upper\`=상악줄 메모, \`memo_lower\`="")와 하악 객체 1개(\`teeth\`=하악치아, \`memo_upper\`="", \`memo_lower\`=하악줄 메모) 총 2개의 객체로 분리하여 출력하세요!
     * **[케이스 B: 1줄 통합]** 하나의 \`[치식십자선]\`에 오른쪽 단계/메모가 **딱 1줄만** 적혀 있는 경우(예: 하악줄Y 또는 중앙Y에만 메모가 1줄 있고 상악줄Y에는 메모가 없는 BOS 등):
       분리하지 말고 **1개의 객체에 해당 십자선의 \`전체\` 치아를 \`teeth\`에 넣고, 그 1줄 메모를 \`memo_upper\`와 \`memo_lower\` 양쪽에 똑같이 적으세요.** (단, "1단계-끝단계"처럼 콜론 뒤 추가 설명이 없는 경우 \`"1단계-끝단계 : "\` 형태로 적어 스텝 파싱이 되도록 하세요.)
     * **[케이스 C: 인라인조건]** \`[치식십자선]\` 안에 \`인라인조건: [27번 치아 괄호메모=(협측 : 2:1~2:끝) / 37번 치아 괄호메모=(설측 : 2:1~2:끝)]\` 처럼 적혀 있으면, 스테이지 번호("2:", "3:")는 떼고 \`"1단계-끝단계 : 협측"\`, \`"1단계-끝단계 : 설측"\` 형태로 변환하여 각각 추출하세요.
   - **type 이름 정규화**: "BC/BOT", "BOT", "BC/MTA", "MTA"는 모두 \`"BC"\`로 적고, 나머지는 아래 표준 명칭 중 일치하는 것이 있으면 맞춰 적으세요.
     ("ABP", "BC", "BOS", "Class 1 elastic", "Class 2 elastic", "Class 3 elastic", "MFT", "Mini implant", "ML elastic", "MTA", "PBB", "Power chain", "Power ridge", "Power ridge Couple", "Vertical ridge", "Vertical ridge Couple", "Bite Ramp")

3. **어태치먼트 추출 (category는 반드시 "AT")**:
   - "AT"와 단계 표시(예: "1-1 step", "1-5 step", "2-1 step", "3-1 step") 및 표([TABLE])가 있는 항목입니다. 한 슬라이드에 표가 2개 있으면 반드시 **각각 별도의 AT 객체 2개로 모두 추출**하세요!
   - **stage_step**: 하이픈(-) 뒤의 숫자가 추가 스텝입니다. 반드시 뒤 숫자를 뽑아 \`"1 Step"\`, \`"5 Step"\` 형식으로 적으세요.
   - **teeth**: \`[AT표 열매칭 확정]\`의 \`빨간색 부착치아\` 배열이 있으면 그대로 사용하고, 없을 때만 표의 U, L 행 중 \`[RED:숫자]\` 치아만 추출하세요!
   - **lingual_teeth (설측 / 협,설측 등 부착 면 특이사항)**:
     * 반드시 \`[AT표 열매칭 확정]\`의 \`치아별 OUT행 기록\`(예: \`33번 OUT="끝(협/설)"\`)을 최우선 기준으로 매칭하세요! (표의 맨 윗줄 OUT은 상악 U행 전용이고, 맨 아랫줄 OUT은 하악 L행 전용입니다. 절대 같은 열의 상악/하악 치아를 서로 섞지 마세요!)
     * 단순히 "끝", "3:끝", "2:끝", "16" 처럼 제거 시기만 적힌 치아는 무시하세요.
     * \`끝(설측)\`, \`2:끝 (설측)\`, \`끝(협,설측)\`, \`끝(협/설)\` 처럼 **부착 면(설측, 협측, 협,설측, 협/설, 순측 등)이 적힌 치아**만 제거 시기를 빼고 위치 텍스트(\`"설측"\`, \`"협,설측"\`, \`"협/설"\`)를 해당 치아 번호에 정확히 매칭하여 \`[{ "tooth": "33", "surface": "협/설" }]\` 형태로 기록하세요!
     * 
4. **slideNumber 필수 기록**:
   - 각 항목이 추출된 슬라이드의 \`slideNumber\` 숫자를 정확히 넣으세요.

### 분석할 슬라이드 데이터:
${JSON.stringify(slides, null, 2)}
`;

    const responseSchema = {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          slideNumber: { type: Type.INTEGER },
          category: { type: Type.STRING, enum: ["부가력", "AT"] },
          title: { type: Type.STRING },
          type: { type: Type.STRING },
          teeth: { type: Type.ARRAY, items: { type: Type.STRING } },
          memo_upper: { type: Type.STRING },
          memo_lower: { type: Type.STRING },
          stage_step: { type: Type.STRING },
          memo: { type: Type.STRING },
          lingual_teeth: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                tooth: { type: Type.STRING },
                surface: { type: Type.STRING },
              },
              required: ["tooth", "surface"],
            },
          },
        },
        required: ["slideNumber", "category", "teeth"],
      },
    };

    const candidates = await getCandidateFlashModels();
    let lastError: any = null;

    for (const modelName of candidates) {
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            responseSchema,
            temperature: 0.1,
          },
        });

        const text = response.text || "[]";
        const rawParsed = JSON.parse(text);

        const normalized = (Array.isArray(rawParsed) ? rawParsed : []).map((item: any) => {
          const outMemos: Record<string, string> = {};
          if (Array.isArray(item.lingual_teeth)) {
            item.lingual_teeth.forEach((lt: any) => {
              if (lt?.tooth && lt?.surface) {
                outMemos[String(lt.tooth)] = String(lt.surface);
              }
            });
          }
          return {
            ...item,
            out_memos: outMemos,
          };
        });

        cachedWorkingModel = modelName; // ✨ 성공한 최신 모델 기억
        return NextResponse.json({ result: normalized, usedModel: modelName });        
      } catch (err: any) {
        console.warn(`[PPTX Parser] ${modelName} 실패, 다음 모델 전환:`, err.message);
        lastError = err;
        continue;
      }
    }

    throw lastError || new Error("사용 가능한 무료 Flash 모델을 찾지 못했습니다.");
  } catch (error: any) {
    console.error("PPTX Parse API Error:", error);
    return NextResponse.json({ error: error.message || "파싱 실패" }, { status: 500 });
  }
}