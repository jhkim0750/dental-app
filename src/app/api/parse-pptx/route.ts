// src/app/api/parse-pptx/route.ts
import { NextResponse } from "next/server";
import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function getCandidateFlashModels(): Promise<string[]> {
  const priorityDefaults = [
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-1.5-flash",
  ];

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

      if (cleanName.includes("flash")) {
        discovered.push(cleanName);
      }
    }

    const ordered: string[] = [];
    for (const p of priorityDefaults) {
      if (discovered.includes(p)) ordered.push(p);
    }
    for (const d of discovered) {
      if (!ordered.includes(d)) ordered.push(d);
    }

    if (ordered.length > 0) return ordered;
  } catch (e) {
    console.warn("모델 목록 조회 실패, 기본 후보군 사용:", e);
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
입력 데이터에는 일반 텍스트([TEXT]), 이미 FDI 두 자리 치아번호로 계산된 치식 십자선([치식십자선]), 그리고 표([TABLE])가 Y좌표 순서대로 주어집니다.

### 핵심 분석 규칙
1. **상단의 일반 치아 이동 요약은 제외**:
   - "Stage 1 : 15단계..." 바로 아래에 부가력 명칭(BOS, BC, BOT, MTA, vertical ridge 등) 없이 단순 이동 방향(": 전방이동", ": 후방이동/회전이동", ": 조이기" 등)만 적힌 치식십자선은 부가력이 아니므로 추출하지 마세요.
   - 만약 슬라이드에 부가력도 없고 AT 표도 없다면("AT, IPR 없음" 등), 빈 배열 \`[]\`을 반환하세요.

2. **부가력 추출 (category는 반드시 "부가력")**:
   - 부가력 명칭(예: vertical ridge couple, Power ridge, Power ridge Couple, Vertical ridge, BOS, BC, BOT, BC/BOT, BC/MTA, MTA, ABP, PBB, Power chain, Bite Ramp 등)이 등장하면 그 아래/옆의 [치식십자선]과 단계 메모를 모두 빠짐없이 추출하세요.
   - **십자선 옆 메모 매칭 규칙**:
     * **[케이스 A: 2줄 분리]** 하나의 \`[치식십자선]\`에 상악치아와 하악치아가 둘 다 있고 오른쪽(또는 인라인조건)에 위줄(상악용)과 아래줄(하악용) 조건이 서로 다르게 2줄로 적혀 있는 경우:
       상악 객체 1개(\`teeth\`=상악치아, \`memo_upper\`=위줄 메모, \`memo_lower\`="")와 하악 객체 1개(\`teeth\`=하악치아, \`memo_upper\`="", \`memo_lower\`=아래줄 메모) 총 2개의 객체로 분리하여 출력하세요!
     * **[케이스 B: 1줄 통합]** 하나의 \`[치식십자선]\`에 상악치아와 하악치아가 둘 다 있는데 오른쪽(중앙Y 부근 등)에 단계/메모가 **딱 1줄만** 적혀 있거나 상하 인라인 조건이 완전히 똑같은 경우:
       분리하지 말고 **1개의 객체에 \`전체\` 치아(상악+하악)를 \`teeth\`에 넣고, 그 1줄 메모를 \`memo_upper\`와 \`memo_lower\` 양쪽에 똑같이 적으세요.** (단, "1단계-끝단계"처럼 콜론 뒤 추가 설명이 없는 경우 \`"1단계-끝단계 : "\` 형태로 적어 스텝 파싱이 되도록 하세요.)
     * **[케이스 C: 인라인조건]** \`[치식십자선]\` 안에 \`인라인조건: [27번 치아 괄호메모=(협측 : 2:1~2:끝) / 37번 치아 괄호메모=(설측 : 2:1~2:끝)]\` 처럼 적혀 있으면, 스테이지 번호("2:", "3:")는 떼고 \`"1단계-끝단계 : 협측"\`, \`"1단계-끝단계 : 설측"\` 형태로 변환하여 상악/하악 각각 추출하세요. ("3:1~:끝" -> "1단계-끝단계 : ")
   - **type 이름 정규화**: "BC/BOT", "BOT", "BC/MTA", "MTA"는 모두 \`"BC"\`로 적고, 나머지는 아래 표준 명칭 중 일치하는 것이 있으면 맞춰 적으세요.
     ("ABP", "BC", "BOS", "Class 1 elastic", "Class 2 elastic", "Class 3 elastic", "MFT", "Mini implant", "ML elastic", "MTA", "PBB", "Power chain", "Power ridge", "Power ridge Couple", "Vertical ridge", "Vertical ridge Couple", "Bite Ramp")

3. **어태치먼트 추출 (category는 반드시 "AT")**:
   - "AT"와 단계 표시(예: "1-1 step", "1-5 step", "2-1 step", "3-1 step") 및 표([TABLE])가 있는 항목입니다. 한 슬라이드에 표가 2개(예: 1-1 step 표와 1-5 step 표) 있으면 반드시 **각각 별도의 AT 객체 2개로 모두 추출**하세요!
   - **stage_step**: 하이픈(-) 뒤의 숫자가 추가 스텝입니다. 반드시 뒤 숫자를 뽑아 \`"1 Step"\`, \`"5 Step"\` 형식으로 적으세요 (예: "1-5 step" -> "5 Step", "2-1 step" -> "1 Step", "3-1 step" -> "1 Step").
   - **teeth**: 표의 U, L 행에 적힌 숫자 중 **\`[RED:숫자]\`로 표시된 빨간색 치아 번호만** 추출하세요!
   - **lingual_teeth (설측 / 협,설측 등 부착 면 특이사항)**:
     * 표의 \`OUT\` 또는 \`제거\` 행에 단순히 "끝", "3:끝", "2:끝", "4" 처럼 제거 시기만 적힌 것은 무시하세요.
     * 단, \`끝(설측)\`, \`2:끝 (설측)\`, \`끝(협,설측)\` 처럼 **괄호 안이나 텍스트에 부착 면(설측, 협측, 협,설측, 순측 등)이 함께 적혀 있는 경우**, 제거 시기("끝", "2:끝")는 빼고 위치 텍스트(\`"설측"\`, \`"협,설측"\`)만 해당 열의 빨간 치아 번호에 매칭하여 \`[{ "tooth": "43", "surface": "협,설측" }]\` 형태로 기록하세요!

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