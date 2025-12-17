// netlify/functions/recommend.js

const TIMEOUT_MS = 9000; // Netlify 10초 제한 고려

export default async (req) => {
  const startTime = Date.now();
  
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // API 키 확인
  const apiKey = process.env.GEMINI_API_KEY;
  const tmdbKey = process.env.TMDB_API_KEY;

  console.log("=".repeat(50));
  console.log("🚀 추천 요청 시작");
  console.log("🔑 Gemini API Key:", apiKey ? `있음 (${apiKey.substring(0, 10)}...)` : "❌ 없음");
  console.log("🔑 TMDB API Key:", tmdbKey ? `있음 (${tmdbKey.substring(0, 10)}...)` : "없음");

  // Body 파싱
  let body;
  try {
    body = await req.json();
  } catch (e) {
    console.error("❌ JSON 파싱 오류:", e);
    return new Response("Invalid JSON", { status: 400 });
  }

  const mode = body.mode === "book" ? "book" : "movie";
  const moodGenre = (body.moodGenre ?? "").trim();
  const theme = (body.theme ?? "").trim();
  const watched = (body.watched ?? "").trim();
  const creatorName = (body.creatorName ?? "").trim();
  const constraints = (body.constraints ?? "").trim();

  console.log("📝 입력 정보:", { mode, moodGenre, theme, watched, creatorName, constraints });

  // API 키가 없으면 즉시 fallback
  if (!apiKey) {
    console.error("❌ GEMINI_API_KEY가 설정되지 않음!");
    console.log("💡 Netlify 환경변수 설정 필요: Site settings > Environment variables");
    return createFallbackResponse(mode, tmdbKey);
  }

  // ============================================
  // Gemini API 호출 시도
  // ============================================
  try {
    console.log("🤖 Gemini API 호출 시작...");
    
    const itemType = mode === "movie" ? "영화" : "도서";
    const creatorLabel = mode === "movie" ? "감독" : "저자";

    // 매우 짧고 명확한 프롬프트
    const prompt = `${itemType} 3개 추천해줘.
조건: ${[moodGenre, theme, watched, creatorName, constraints].filter(Boolean).join(", ") || "없음"}

다음 JSON 형식으로만 답변:
[{"title":"제목","creator":"${creatorLabel}","year":"연도","reason":"추천이유"}]`;

    console.log("📤 프롬프트:", prompt);

    // ★ [수정됨] 재시도 로직을 위해 모델명과 옵션을 분리
    let model = "gemini-1.5-flash";
    let endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    // Gemini 호출 (타임아웃 포함)
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    // 요청 옵션 (재사용을 위해 분리)
    const requestOptions = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [{ text: prompt }]
        }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 600,
          topP: 0.9,
        },
      }),
      signal: controller.signal
    };

    // 1차 호출 시도
    let response = await fetch(endpoint, requestOptions);

    // ★ [추가됨] 404 에러(모델 없음) 발생 시 자동 재시도
    if (response.status === 404) {
        console.warn(`⚠️ ${model} 모델 404 에러 발생. Gemini Pro 모델로 자동 재시도합니다...`);
        
        // 모델 변경 (gemini-pro)
        model = "gemini-pro";
        endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        
        // 재요청 (같은 옵션 사용)
        response = await fetch(endpoint, requestOptions);
    }

    clearTimeout(timeoutId);

    const elapsed = Date.now() - startTime;
    console.log(`⏱️ Gemini 응답 시간: ${elapsed}ms (사용 모델: ${model})`);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ Gemini API 오류 (${response.status}):`, errorText);
      
      // API 키 오류인 경우
      if (response.status === 400 || response.status === 403) {
        console.error("🔴 API 키가 유효하지 않거나 할당량 초과!");
      }
      
      throw new Error(`Gemini API Error: ${response.status}`);
    }

    // 응답 파싱
    const json = await response.json();
    let rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";

    if (!rawText) {
      console.error("❌ Gemini 빈 응답");
      throw new Error("Empty response from Gemini");
    }

    console.log("📥 Gemini 응답 (첫 100자):", rawText.substring(0, 100));

    // JSON 추출
    rawText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
    const jsonMatch = rawText.match(/\[[\s\S]*?\]/);
    
    if (!jsonMatch) {
      console.error("❌ JSON 형식 없음. 원본:", rawText);
      throw new Error("No valid JSON found");
    }

    let recommendations;
    try {
      recommendations = JSON.parse(jsonMatch[0]);
    } catch (parseError) {
      console.error("❌ JSON 파싱 실패:", parseError.message);
      console.error("파싱 시도한 텍스트:", jsonMatch[0]);
      throw new Error("JSON parse failed");
    }

    if (!Array.isArray(recommendations) || recommendations.length === 0) {
      console.error("❌ 추천 배열이 비어있음");
      throw new Error("Empty recommendations");
    }

    console.log(`✅ ${recommendations.length}개 추천 받음`);

    // 이미지 검색 (빠른 타임아웃)
    const items = await addImages(recommendations.slice(0, 3), mode, tmdbKey);

    const totalElapsed = Date.now() - startTime;
    console.log(`✅ 전체 완료: ${totalElapsed}ms`);
    console.log("=".repeat(50));

    return new Response(JSON.stringify({ mode, items }), {
      status: 200,
      headers: { 
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache"
      },
    });

  } catch (error) {
    const elapsed = Date.now() - startTime;
    console.error(`❌ 오류 발생 (${elapsed}ms):`, error.message);
    console.log("🔄 Fallback 응답으로 전환");
    console.log("=".repeat(50));
    
    return createFallbackResponse(mode, tmdbKey);
  }
};

// ============================================
// 이미지 추가 (매우 빠른 타임아웃)
// ============================================
async function addImages(recommendations, mode, tmdbKey) {
  console.log(`🖼️ 이미지 검색 시작 (${recommendations.length}개)`);
  
  const promises = recommendations.map(async (item) => {
    let posterUrl = null;

    try {
      if (mode === "movie" && tmdbKey) {
        posterUrl = await fetchMoviePoster(item.title, item.year, tmdbKey);
      } else if (mode === "book") {
        posterUrl = await fetchBookCover(item.title, item.creator);
      }
    } catch (e) {
      console.warn(`⚠️ 이미지 검색 실패: ${item.title}`);
    }

    return {
      title: item.title || "제목 없음",
      creator: item.creator || "",
      year: item.year || "",
      reason: item.reason || "추천 작품입니다.",
      posterUrl: posterUrl
    };
  });

  const items = await Promise.all(promises);
  const foundCount = items.filter(i => i.posterUrl).length;
  console.log(`📊 이미지 검색 완료: ${foundCount}/${items.length}개 찾음`);
  
  return items;
}

// TMDB 영화 포스터
async function fetchMoviePoster(title, year, apiKey) {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);

    let url = `https://api.themoviedb.org/3/search/movie?api_key=${apiKey}&query=${encodeURIComponent(title)}&language=ko-KR`;
    if (year) url += `&year=${year}`;

    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!res.ok) return null;

    const data = await res.json();
    const posterPath = data.results?.[0]?.poster_path;
    
    if (posterPath) {
      const posterUrl = `https://image.tmdb.org/t/p/w500${posterPath}`;
      console.log(`  ✅ TMDB: ${title} → ${posterUrl}`);
      return posterUrl;
    }
    
    console.log(`  ⚠️ TMDB: ${title} → 포스터 없음`);
    return null;
  } catch (e) {
    console.log(`  ❌ TMDB: ${title} → 오류`);
    return null;
  }
}

// Google Books 표지
async function fetchBookCover(title, author) {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);

    let query = title;
    if (author) query += `+inauthor:${author}`;

    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=3`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!res.ok) return null;

    const data = await res.json();
    
    if (data.items) {
      for (const item of data.items) {
        const thumbnail = item.volumeInfo?.imageLinks?.thumbnail;
        if (thumbnail) {
          const coverUrl = thumbnail.replace('http://', 'https://').replace('zoom=1', 'zoom=2');
          console.log(`  ✅ Books: ${title} → ${coverUrl}`);
          return coverUrl;
        }
      }
    }
    
    console.log(`  ⚠️ Books: ${title} → 표지 없음`);
    return null;
  } catch (e) {
    console.log(`  ❌ Books: ${title} → 오류`);
    return null;
  }
}

// ============================================
// Fallback 응답 (이미지 포함)
// ============================================
async function createFallbackResponse(mode, tmdbKey) {
  console.log("🔄 Fallback 데이터 생성 중...");

  const fallbackData = mode === "movie" ? [
    { title: "쇼생크 탈출", creator: "프랭크 다라본트", year: "1994", reason: "희망과 자유를 그린 감동적인 드라마의 걸작" },
    { title: "인터스텔라", creator: "크리스토퍼 놀란", year: "2014", reason: "우주를 배경으로 한 장대한 SF 서사시" },
    { title: "기생충", creator: "봉준호", year: "2019", reason: "계급 갈등을 날카롭게 포착한 칸 황금종려상 수상작" }
  ] : [
    { title: "데미안", creator: "헤르만 헤세", year: "1919", reason: "자아 발견의 여정을 그린 성장소설의 고전" },
    { title: "어린왕자", creator: "생텍쥐페리", year: "1943", reason: "사랑과 우정의 본질을 담은 영원한 베스트셀러" },
    { title: "1984", creator: "조지 오웰", year: "1949", reason: "전체주의의 공포를 예견한 디스토피아 문학의 걸작" }
  ];

  // Fallback에도 이미지 시도
  const items = await addImages(fallbackData, mode, tmdbKey);

  console.log("✅ Fallback 응답 준비 완료");

  return new Response(JSON.stringify({ 
    mode, 
    items,
    note: "fallback" 
  }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}