# Screen Demo Studio (`ai-screen-studio`)

브라우저 자동화 동작을 **1:1로 정밀 캡처·재현**하고, **시선 추적 줌/팬 · 가상 커서 · AI 매뉴얼 대본 & Edge-TTS 음성 · 오프닝/목차 슬라이드 · 부분 블러 · 구간 편집/병합 · Remotion MP4 렌더링**까지 하나의 스튜디오에서 완성하는 AI 매뉴얼 영상 제작 플랫폼입니다.

> 📦 **최신 버전 `v0.4.2`** — [GitHub Releases에서 Windows 설치 파일(`.exe`) 다운로드](https://github.com/handsun000/ai-screen-studio/releases/latest)
> 📖 **사용자 매뉴얼**: [Markdown 매뉴얼 (`docs/USER_MANUAL.md`)](docs/USER_MANUAL.md) · [인터랙티브 단일 HTML 매뉴얼 (`docs/USER_MANUAL.html`)](docs/USER_MANUAL.html)

---

## ⬇️ Windows 설치 파일 다운로드 (무설치 번들 내장)

일반 사용자는 Node.js, Python, FFmpeg, Playwright를 별도로 설치할 필요 없이 포터블 런타임이 모두 포함된 Windows NSIS 인스톨러를 내려받아 바로 실행할 수 있습니다.

1. **[Releases 페이지](https://github.com/handsun000/ai-screen-studio/releases/latest)**에서 `Screen Demo Studio Setup <version>.exe`를 다운로드하여 실행합니다.
2. 설치 후 앱을 실행하면 데스크톱 창(내장 대시보드 `http://localhost:3333`)이 열립니다.
3. 이후 새 버전이 배포되면 스튜디오 우측 상단 업데이트 위젯(`electron-updater` 연동)에서 **앱 내 원클릭 업데이트**가 가능합니다.

---

## 🔄 핵심 파이프라인

```mermaid
flowchart LR
    A["웹 대시보드 (:3333)<br/>스포이드 시범 / 플랜 편집"] -->|"browse-plan.json<br/>(영상 의도 · recordOptions)"| B["Playwright 녹화 엔진<br/>scripts/record.ts"]
    B <-->|"실시간 DOM 자가 치유"| C["AI 통합 엔진 (API / CLI)<br/>elementSelfHealer & aiClient"]
    B -->|"recording.mp4 + moments.json"| D["줌/팬 타임라인 분석<br/>scripts/build-edit-plan.py"]
    D -->|"edit-plan.json"| E["AI 대본 · Edge-TTS · 브랜드 슬라이드<br/>narrationService & slideVideoComposer"]
    E -->|"컷 · 블러 · 병합 · 격리 렌더링"| F["Remotion MP4 출력<br/>output/<slug>.mp4"]
```

---

## ✨ 주요 기능

### 1. 시나리오 녹화 & 플랜 편집 (`Tab 1`)
- **스포이드 실시간 시범 캡처 (`actionRecorderService.ts`)**: 실제 브라우저에서 클릭·우클릭·호버·드래그·타이핑·`<select>`·파일 첨부·마우스 휠 스크롤을 캡처하고, 실시간 DOM 유일 매칭 검증(`verifyAndRankCandidatesInLiveDom`)으로 견고한 셀렉터를 생성합니다.
- **멀티창·모달·리치 에디터 대응**: 중첩 팝업 스택(`pageStack`), `.layer_pop`/`.ui-dialog` 모달 스코핑, 리치 에디터 기본 템플릿 보존, HUD 회피, 실행 취소(`Undo`)·단계별 삭제 지원.
- **`🎯 영상 의도` & 원클릭 목적 칩**: 플랜 상단에서 영상의 목적을 입력하거나 `[+ 신입 교육용]` 등 칩으로 지정하면 AI 대본 생성 프롬프트 최우선 기준으로 연동됩니다 (`browse-plan.json` ↔ `narration.json` 양방향 동기화).
- **시나리오별 녹화 옵션 & 안전장치**: 인라인 후속 대기 편집, `대본·음성`/`오프닝 슬라이드` 생성 여부(`recordOptions`), 잠금 보호, 스냅샷 버전 백업·복원, 로그인 세션 상태 확인 및 갱신.

### 2. 시나리오 & 영상 스튜디오 (`Tab 2`)
- **4단 멀티트랙 타임라인 & 플레이헤드**: 모멘트·대본·구간 컷·블러 트랙을 한눈에 보고, 드래그 가능한 플레이헤드·실시간 시간 배지·`Ctrl + 휠` 줌으로 프레임을 정밀 탐색합니다 (`timeline-adapter.js` ↔ `FrameMapper.ts` 1:1 시간축 단일화).
- **AI 대본 · Edge-TTS 음성 · `용어·말투` 사전**: 화면 맥락과 `영상 의도`를 반영한 매뉴얼 대본 생성, 단어 치환 표(`원래 단어 → 바꿀 단어`)·말투 규칙·참고 수정 예시 관리, 타임워프(`TimeRegion`) 무음/정지 홀드 자동 동기화.
- **사이트 브랜드 & 오프닝/목차 슬라이드 (`siteBrandService.ts`, `slideVideoComposer.ts`)**: 대상 사이트의 상단 헤더 테마 색상과 로고(`logo.png`)를 자동 추출해 오프닝 `Contents` 슬라이드와 병합 표지/대목차를 생성합니다.
- **자막 커스터마이징**: 위치(상단/중앙/하단), 가로 정렬(좌/중/우), 글자 크기, 색상, 배경 투명도, 90% 안전 영역 가이드를 실시간 미리보기와 최종 MP4·고속 재합성에 동일하게 반영합니다.
- **비파괴 부분 블러 & 민감정보 추적 (`BlurOverlay.tsx`)**: 카메라 줌인 좌표를 1:1로 추적하는 블러 영역과 실시간 DOM 민감요소 자동 감지를 지원합니다.
- **구간 컷 · 클립 끼워넣기 · 선택 구간 복구 · 영상 병합**: 타임라인 구간 일괄 컷, 다른 시나리오 클립 중간 삽입(`insert-clip`), 편집 이력별 선택 복원(`before_restore` 백업 포함), `✨ 단일 영상 완성` / `📚 챕터별 종합본` 병합 및 실시간 진행률·중지 지원.
- **시나리오별 격리 백그라운드 렌더링**: 우측 하단 플로팅 도크(`#background-render-dock`)를 통해 다른 작업을 방해하지 않고 `30fps`/`60fps` MP4를 출력합니다.

### 3. 녹화 진행 현황 모니터 (`Tab 3`)
- **5단계 진행 카드 & 단계별 소요 시간**: `1. 브라우저 준비 → 2. 시나리오 녹화 → 3. 줌·편집 분석 → 4. AI 대본·음성 → 5. 완료` 상태와 소요 시간, 생략 옵션 적용 시 `건너뜀` 배지를 정확히 표시합니다.
- **사용자 친화적 실시간 진행 내역 피드**: 디버그 로그를 걸러내고 주요 동작(`이동`, `클릭`, `입력` 등)과 자동 보정 내역만 읽기 쉬운 한국어로 실시간 표시합니다.
- **완료 결과 요약 카드**: 실제 녹화 영상 길이, 실행 단계·감지 이벤트 수, 자가 치유 건수, 생성 결과물 상태를 요약해 스튜디오로 바로 연결합니다.
- **접이식 상세 로그**: 평상시에는 접혀 있으며, 녹화 실패 시 자동으로 펼쳐지고 첫 오류 줄로 스크롤됩니다.

### 4. 통합 AI 실행 엔진 (`🔌 API` / `💻 CLI` 이원화)
- 대시보드 헤더에서 **API 모드**(`Gemini` · `OpenAI` · `Anthropic` · `Custom`)와 **로컬 CLI 모드**(`Antigravity CLI` · `NAON CODE` · `Claude Code` · `Gemini` · `Codex` · `Ollama` · `Copilot`)를 즉시 전환할 수 있으며, 미설치 CLI 원클릭 설치와 실행 실패 시 실시간 DOM 자가 치유(`elementSelfHealer.ts`)를 지원합니다.

---

## 🚀 로컬 소스 코드 실행 (개발자용)

### 사전 요구 사항
- **Node.js** 18 이상 (권장 20/22 LTS)
- **Python** 3.10 이상 (`edge-tts` 등 `requirements.txt` 의존성 포함)
- **FFmpeg** / **FFprobe** (`PATH` 등록 필요)
- **Playwright Chromium** (`npx playwright install chromium`)

### 설치 및 실행

```bash
git clone https://github.com/handsun000/ai-screen-studio.git
cd ai-screen-studio

npm install
pip install -r requirements.txt
npx playwright install chromium

# 환경 변수 설정 파일 복사 후 필요한 값 입력
cp .env.example .env

# 시스템 의존성 및 설정 헬스체크
npm run doctor

# 웹 대시보드 서버 실행 (기본 포트: http://localhost:3333)
npm run dashboard

# 또는 Electron 데스크톱 앱으로 직접 실행
npm run desktop
```

### 주요 환경 변수 (`.env.example` 참고)

| 변수명 | 설명 | 기본/예시 |
|---|---|---|
| `AI_MODE` | AI 실행 모드 (`cli` 또는 `api`) | `cli` |
| `AI_CLI_PROVIDER` | CLI 공급자 (`agy`, `naoncode`, `claude`, `gemini`, `codex`, `ollama`, `copilot`) | `agy` |
| `AI_API_PROVIDER` | API 공급자 (`gemini`, `openai`, `anthropic`, `custom`) | `gemini` |
| `GEMINI_API_KEY` | Gemini API 키 (`api` 모드 사용 시) | — |
| `TARGET_BASE_URL` | 기본 대상 웹 서비스 URL (선택) | — |
| `DASHBOARD_PORT` | 대시보드 서버 포트 | `3333` |

---

## 🛠️ 주요 명령어

```bash
# 실행
npm run dashboard          # 웹 대시보드 서버 (http://localhost:3333)
npm run desktop            # Electron 데스크톱 스튜디오 실행
npm run record -- <slug>   # 특정 시나리오 CLI 녹화 실행

# 패키징 & 배포 (Windows NSIS 인스톨러)
npm run bundle:resources   # FFmpeg · Embedded Python(+edge-tts) · Chromium 번들링
npm run verify:package     # 포터블 번들 파이프라인 9단계 검증
npm run build:exe          # 번들링 + 검증 + dist/ 설치 파일(.exe) 빌드

# 점검 & 테스트 스위트
npx tsc --noEmit           # TypeScript 타입 체크
npm run doctor             # 환경 헬스체크 (doctor:fix 자동 보정)
npm run test:core          # 핵심 안전·DOM 계약·AST·자율복구 통합 검사
npm run test:timeline      # dashboard/modules/timeline-adapter.js ↔ FrameMapper 1:1 동치성
npm run test:narration     # 영상 의도 우선순위 & 대본 프롬프트 품질 검사
npm run test:blur          # 부분 블러 & 줌 추적 파이프라인 검사
npm run test:cut           # 선택 구간 컷 및 복원 검사
npm run test:insert        # 클립 중간 끼워넣기 검사
npm run test:merge         # 단일/챕터별 병합 모드 검사
npm run test:scroll        # 중첩 스크롤 & iframe 좌표 캡처 검사
```

---

## 📁 프로젝트 구조

```text
ai-screen-studio/
├── .github/workflows/       # GitHub Actions Windows 릴리스 자동 빌드
├── dashboard/               # 웹 스튜디오 UI (index.html, style.css, app.js + 15개 ES 모듈)
│   └── modules/             # studio-state, timeline-adapter, narration-studio, render-terminal 등
├── scripts/                 # 대시보드 서버, 녹화/편집/TTS/번들링/테스트 스크립트
│   ├── dashboard-server.ts  # Express + SSE 백엔드 API 서버
│   ├── record.ts            # Playwright 시나리오 녹화 및 자가 치유 러너
│   ├── build-edit-plan.py   # 클릭/입력 기반 줌·팬 키프레임 생성기
│   └── synthesize-tts.py    # Edge-TTS 음성 합성기
├── src/
│   ├── Root.tsx             # Remotion 컴포지션 엔트리 (calculateMetadata)
│   ├── ScreenDemo.tsx       # 메인 비디오 컴포지션
│   ├── components/          # CameraTransform, BlurOverlay, NarrationTrack, FrameMapper 등
│   └── services/            # aiClient, actionRecorderService, narrationService, videoEditorService 등
├── docs/                    # CHANGELOG.md, SESSION_HANDOFF.md
├── electron-builder.yml     # Windows NSIS 인스톨러 설정
├── package.json
└── README.md
```

---

## 📄 License

MIT License — See [LICENSE](LICENSE) for details.  
Based on [Third-Space-interactive/screen-demo](https://github.com/Third-Space-interactive/screen-demo).
