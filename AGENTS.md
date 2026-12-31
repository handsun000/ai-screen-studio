# AGENTS.md — Screen Demo Studio 아키텍처 및 엔지니어링 핵심 원칙

이 문서는 **Screen Demo Studio (`ai-screen-studio`)**의 아키텍처, 파이프라인, 그리고 AI 에이전트가 코드를 수정·검증할 때 반드시 준수해야 하는 핵심 엔지니어링 원칙을 정의합니다.
*(주의: 시스템 프롬프트 `<user_rules>` 자동 주입 시 뒷부분이 잘리지 않도록 이 문서의 전체 크기는 항상 **20KB 이하**로 유지하며, 세부 변경 이력은 [docs/CHANGELOG.md](docs/CHANGELOG.md)에 기록합니다.)*

---

## 1. 프로젝트 개요 및 핵심 철학 (Core Philosophy)

* **프로젝트명**: Screen Demo Studio (`ai-screen-studio`) / **대시보드**: `http://localhost:3333` (`npm run dashboard` / `scripts/dashboard-server.ts`)
* **핵심 철학 2대 원칙**:
  1. **클릭한 대로 정확히 재현 (What You Click Is What Gets Recorded)**: 동작 감지(스포이드, `actionRecorderService.ts`)로 캡처한 클릭·우클릭·호버·드래그·타이핑·드롭다운선택·파일첨부·휠스크롤은 재생 엔진(`scripts/record.ts`)에서 **사용자가 의도한 바로 그 요소**에 1:1로 재현되어야 합니다.
  2. **전 모듈·전 사이트 범용 설계 (Universal Multi-Site Design — No Single-Scenario Hacks)**: 외부 웹 서비스, SPA, 그룹웨어 어떤 모듈에서도 작동하는 **범용 메커니즘**만 사용하며 특정 도메인·시나리오용 하드코딩을 금지합니다.

---

## 2. 시스템 파이프라인 및 주요 파일 구조

```mermaid
graph LR
    UI[웹 대시보드 :3333] -->|스포이드 시범| Recorder[actionRecorderService.ts]
    Recorder --> Sanitizer[planSanitizer.ts] -->|browse-plan.json| Runner[scripts/record.ts]
    Runner <-->|자가 치유| Healer[elementSelfHealer.ts]
    Runner -->|recording.mp4 + moments.json| EditPlan[build-edit-plan.py] -->|edit-plan.json| Narration[narrationService.ts & synthesize-tts.py]
    Narration -->|TTS + 타임라인| Remotion[src/Root.tsx & renderRunner.ts]
    AIClient[aiClient.ts] <-->|API / CLI 모드| Recorder & Healer & Narration
```

| 구분 | 파일 경로 | 역할 |
| :--- | :--- | :--- |
| **대시보드 서버/UI** | `scripts/dashboard-server.ts`, `dashboard/index.html`, `dashboard/style.css`, `dashboard/app.js`, `dashboard/modules/*` | 오케스트레이터(`app.js`) + 15개 ES 모듈(`studio-state`, `timeline-adapter`, `blur-editor`, `settings-ai-modal`, `scenario-list`, `merge-queue`, `video-cut-editor`, `timeline-player`, `brand-toc-editor`, `narration-studio`, `plan-editor`, `render-terminal` 등) 기반 UI 제어 |
| **통합 AI 실행 엔진** | `src/services/aiClient.ts`, `src/services/configManager.ts`, `src/services/aiUsageTracker.ts` | **API 모드**(`Gemini`/`OpenAI`/`Anthropic`/`Custom`) 및 **CLI 모드**(`agy` / `naoncode` / `claude` / `gemini` / `codex` / `ollama` / `copilot`) 통합 실행 및 사용량 추적 |
| **동작 감지(스포이드)** | `src/services/actionRecorderService.ts` | 실시간 브라우저에서 `click`, `rightclick`, `hover`, `dragAndDrop`, `type`, `selectOption`, `upload`, `scroll`, `windowBounds`/`viewport`, `targetHtml` 포착 |
| **플랜 정제 & 탐색** | `src/services/planSanitizer.ts`, `src/services/geminiPlanner.ts`, `src/services/groupwareCatalog.ts` | 셀렉터 정규화, `targetHtml` 기반 고유 속성/텍스트 보강, 중복/오탐 이벤트 정리(자연어 플래너 백엔드 API 포함) |
| **브라우저 녹화 & 치유** | `scripts/record.ts`, `src/services/recorder/*`, `src/services/elementSelfHealer.ts`, `src/services/authManager.ts` | Playwright 시나리오 재생, 창 크기/위치 1:1 동기화, 멀티창(`pageStack`)/모달/트리/드래그/업로드/스크롤 제어, 민감요소 추적 및 실시간 DOM 자가 치유, 로딩 대기/자동 컷, `.env` 자동 재로그인 |
| **AI 대본 & 슬라이드** | `src/services/narrationService.ts`, `scripts/synthesize-tts.py`, `src/services/siteBrandService.ts`, `src/services/slideVideoComposer.ts` | Why/개념 중심 매뉴얼 대본·Edge-TTS 합성, 사이트 헤더 테마 컬러·투명 로고 추출(`data/_site_brands/<host>/`), 오프닝·통합 표지/목차 슬라이드 합성 |
| **편집/병합 & 렌더링** | `scripts/build-edit-plan.py`, `src/components/FrameMapper.ts`, `dashboard/modules/timeline-adapter.js`, `src/components/BlurOverlay.tsx`, `src/services/videoEditorService.ts`, `src/services/renderRunner.ts` | 줌/팬 키프레임, 시간축 단일화(`FrameMapper`/`timeline-adapter`), 커서/줌/블러 동기화, 구간 컷·끼워넣기·선택복구, 통합 목차 병합, 격리 MP4 렌더링(30/60fps) |

---

## 3. 7대 핵심 엔지니어링 원칙 (Engineering Rules)

### 원칙 1. 동작 감지(스포이드) 셀렉터 생성 및 이벤트 캡처 정밀화 (`actionRecorderService.ts`)
1. **고유 식별 속성·정확 텍스트·형제 문맥 스코핑 최우선 및 실시간 DOM 검증(`verifyAndRankCandidatesInLiveDom`)**:
   - 동적 목록/트리에서는 `:nth-of-type(n)` 대신 **`id`/`name`/고유 데이터 속성(`data-*-id`) → 정확 텍스트/행·트리노드 스코핑(`:text-is('...')`, `[title='...']`) → 구조적 경로** 순으로 구성합니다. *(참고: 그룹웨어 트리/목록 예: `#orgUserList`, `.dynatree-container`, `li:has(a.dynatree-title:text-is('...'))`)*
   - 후보 셀렉터는 캡처 즉시 실제 DOM에 실행해 **유일 매칭(`1 of 1`) 1순위**, 첫 번째 매칭(`1 of N`) 2순위, **`matchIdx > 0`은 폐기**.
2. **범용 자식 요소 핑거프린팅 및 긴 인라인 `style` 제거**:
   - 자체 `id` 없는 `<label>`, `<a>`, `<button>` 클릭 시 자식 `<input id/name/value>`, 고유 데이터 속성, 시각 클래스를 추출해 `label:has(#childId):visible` 형태로 생성하고 60자 초과 인라인 `style`을 제거합니다.
3. **가시성 기반 중복 ID 판별(`isStableId`) 및 상태 클래스 제거**:
   - 보이는(`visible`) 요소 중 중복 ID, 동적 해시/테이블 헤더 ID(`/^th\d+$/i`)는 거부하되 숨겨진 템플릿 내 동명 ID는 채택합니다. 숫자로 시작하는 클래스는 `[class~='1400']`으로 변환하고 `.hover`, `.active`, `.focus`, `.dynatree-expanded`, `.chkbox_on` 등 상태 클래스는 제외합니다.
4. **오탐/중복 이벤트 차단 및 리치 입력·창 크기/HUD 보호**:
   - `<label>` 클릭 후 80ms 이내 합성 `<input>` 클릭, 커스텀 스크롤바(`mCSB_dragger`) 오탐, `Enter` 재장전, 카드 중복 `hover`, 자기 드래그를 차단합니다.
   - 리치 에디터 기본 양식은 추가 입력분만 추출하고, `<select>`(`selectOption`), 파일 첨부(`upload`), 우클릭(`rightclick`), 휠 스크롤(`wheel` 디바운스/병합), 창 크기(`windowBounds`/`viewport`) 저장 및 HUD(`#__sd_recorder_hud`) 회피를 보장합니다.

### 원칙 2. 플랜 정제기(`planSanitizer.ts`) 보존 및 정규화 규칙
1. **`recordedByEyedropper: true` 액션 존중 및 최상위 태그 기준 `targetHtml` 보강**:
   - 사용자가 직접 시연한 액션(초반 로그인 시연 포함)을 임의로 삭제하거나 덮어쓰지 않으며, `targetHtml` 속성 추출 시 반드시 최상위 여는 태그(`outerOpenTag`)에서만 `id`/`title`을 추출하고 HTML 엔티티를 디코딩합니다.
2. **따옴표 인식 셀렉터 분리(`splitSelectorCandidates`) 및 동적 생성 항목 우선순위**:
   - 속성값/텍스트 내부에 콤마(`,`)가 포함된 셀렉터가 깨지지 않도록 `splitSelectorCandidates`를 사용하며, 재녹화 시마다 DB ID(`data-*-id`)가 바뀌는 동적 항목은 **Tier 1(이름/제목 텍스트 및 행 스코핑) → Tier 2(고유 엔티티 ID)** 순서로 배치합니다.

### 원칙 3. 브라우저 녹화 엔진 정밀 제어 (`scripts/record.ts`, `src/services/recorder/`)
1. **선제적 스크래핑 및 스포이드 시나리오 임의 개입 금지**:
   - `case "type":`에서 검색어를 가짜 텍스트로 오판해 화면 첫 번째 항목을 미리 스크래핑하거나 후속 액션을 덮어쓰지 않으며, 스포이드(`recordedByEyedropper: true`) 시나리오에서는 가짜 텍스트 자동 주입 등 보조 로직 개입을 차단합니다.
2. **창 위치/해상도 1:1 재현, 자식 팝업(`pageStack`) 보존 및 방해 팝업 차단**:
   - 기록된 `windowBounds`와 `viewport`를 `--window-position`/`--window-size` 및 `recordVideo.size`에 1:1 반영하고, `window.open` 팝업은 실제 자식 팝업(`pageStack`)에서 실행 후 닫아 부모 창의 SPA/DOM 상태를 보존합니다(백그라운드 푸시 팝업 등은 차단).
3. **모달 스코핑, 복구(`autoRecoverActiveModals`), 원자적 타겟 보호, 에디터 이어쓰기**:
   - `.ui-dialog:visible`/`.modal:visible` 모달이 열려 있을 때는 최상단 모달 내부를 우선 탐색하되 달력/시간 피커·자동완성 팝오버는 루트 탐색을 허용하며, 닫힘 전환을 안정적으로 대기합니다.
   - 원자적 컨트롤(`a`, `button`, `label`, `input`)은 내부 자식으로 재탐색하지 않으며(`resolveAtomicTarget`), 기본 템플릿이 있는 리치 에디터는 커서를 본문 끝으로 이동해 이어 씁니다.
4. **범용 로딩 대기·자동 컷(`loadingUtils.ts`) 및 `.env` 세션 자동 갱신(`authManager.ts`)**:
   - `click`/`navigate`/`wait` 시 범용 로딩 오버레이·스피너 완료를 대기하고, 장시간 로딩 구간은 나레이션 생성 전 `isFreshBodyRecording` 컷으로 정리합니다.
   - 세션 만료 시 `tryAutoLoginWithEnv`로 `.env`(`AUTO_LOGIN_HOST`/`AUTO_LOGIN_USER`/`AUTO_LOGIN_PASSWORD`) 기반 헤드리스 자동 로그인을 우선 시도하며, 계정·비밀번호는 절대 코드나 로그에 하드코딩·출력하지 않습니다.

### 원칙 4. 통합 AI 실행 엔진 (`API 모드 / CLI 모드`) 및 실시간 자가 치유 (`aiClient.ts`, `elementSelfHealer.ts`)
1. **API 모드(`api`) & 로컬 CLI 모드(`cli`) 이원화 지원**:
   - 대시보드 헤더(`[🔌 API | 💻 CLI]`), 나레이션 툴바, `#pill-ai` 모달에서 즉시 전환 및 `.env` 영속화.
   - **CLI 모드(`cli`)**: `agy`, `naoncode`(`acp` JSON-RPC), `claude`, `gemini`, `codex`, `ollama`는 `stdin` 파이프로 전달하고 `copilot`은 `-p` 인자로 전달하여 대본·자가 치유를 수행합니다(Windows `.cmd` 래퍼는 Node 엔트리 직접 실행 및 타임아웃 시 프로세스 트리 종료 적용).
2. **무추측 원칙 (Zero-Guessing Policy) 및 단일 패스 자가 치유 완료**:
   - `LiveDOMCandidate`에 없는 가상 ID를 추측하지 않으며, 치유된 셀렉터는 `browse-plan.json`에 즉시 반영하고 **재녹화(2-Pass) 없이 현재 녹화본으로 즉시 후가공 완료**합니다.

### 원칙 5. AI 내레이션 대본, 사이트 마스터 슬라이드(`Contents`) 및 타임워프 싱크 (`narrationService.ts`, `siteBrandService.ts`, `slideVideoComposer.ts`, `FrameMapper.ts`)
1. **기능 개념·역할('What & Why') 해설 및 녹화 종료 시 오프닝 슬라이드+음성 즉시 합성**:
   - 메뉴/기능 진입 시 그 메뉴의 개념과 목적(Why)을 함께 해설하며, 녹화 종료 시 AI 대본·목차(`introToc`)·Edge-TTS 음성을 생성하고 `recording.mp4` 앞단(`0:00~introDurationMs`)에 오프닝 슬라이드 영상을 즉시 합성합니다(`recording.body.mp4`/`moments.body.json` 순수 본문 보존).
   - 타임워프(`timeRegions`) 및 `edit-plan.json` 동기화는 `narrationService.ts`의 `computeTimeRegionsAndSyncCues`를 단일 진실 원천(Single Source of Truth)으로 사용하며, `synthesize-tts.py`는 `--tts-only` 호출 시 음성 합성과 길이 측정만 수행합니다.
2. **URL별 사이트 마스터 슬라이드 디자인 규칙 및 중복 오버레이/홀드 금지**:
   - `siteBrandService.ts`는 상단 헤더 픽셀 히스토그램에서 실제 사이트 테마 컬러와 좌측 상단 로고(배경 투명화 `logo.png`)를 추출해 `data/_site_brands/<host>/`에 마스터로 캐싱합니다.
   - 개별 시나리오 오프닝 슬라이드는 **전체 화면 `Contents` 세부내용 목차 전용 슬라이드**로 구성하며(버전 정보·구어체 대본 제거), 병합(`mergeRenderedVideos`) 시 **`[표지] → [대목차(Master Contents)] → ([챕터 Contents → 본문] × N)`**(또는 `single` 모드 단일 표지) 구조로 결합합니다.
   - `introBakedIntoVideo: true`인 경우 `#live-intro-toc-overlay`나 `IntroTocOverlay.tsx`를 중복 표시하지 않으며, 첫 구간(`i === 0`)에는 추가 홀드(`autoHoldMs = 0`)를 부여하지 않습니다.
3. **타임워프(`TimeRegion`) 구간 연장, `timeline-adapter.js` 단일화 및 `compTimeMs` 기준 동기화**:
   - 부족한 시간(`autoHoldMs` + `extraHoldMs`)만큼 화면을 홀드(`editPlan.timeRegions`)하며, 가상 커서·카메라 줌·블러 오버레이(`BlurOverlay.tsx`)는 **최종 합성 타임라인(`compTimeMs` / `compFrame`)** 기준으로 동기화합니다.
   - 프론트엔드의 `isMergedScenarioDetails`, `raw ↔ comp ↔ player` 시간축·카메라 계산은 **`dashboard/modules/timeline-adapter.js` 단일 진실 원천**을 사용하며 `npm run test:timeline`으로 `FrameMapper.ts`와 1:1 동치성을 검증합니다(병합 영상 블러 베이킹은 FFmpeg `-noaccurate_seek` + 프레임 정밀 컷/오디오 1:1 먹싱 적용).

### 원칙 6. 시나리오별 완전 격리 백그라운드 렌더링 및 비디오 편집 (`renderRunner.ts`, `src/Root.tsx`, `videoEditorService.ts`, `dashboard/`)
1. **공용 파일 덮어쓰기 절대 금지 & 마스터 캔버스 호환**:
   - `src/Root.tsx`는 `calculateMetadata`를 통해 시나리오별 `fps`, `durationInFrames`(및 명시적 `width`/`height` 전달 시 반영, 기본 `1920×1080` + `FloatingWindow` 종횡비 맞춤)를 결정하며, `renderRunner.ts`는 격리 경로(`renders/<slug>-<taskId>/recording.mp4`)에 하드링크로 스테이징한 뒤 종료 즉시 정리합니다.
2. **비간섭 대시보드 UI/SSE 분리, 고속 렌더링(30/60fps) 및 안전 파일 교체**:
   - 우측 하단 플로팅 도크(`#background-render-dock`)와 전용 SSE 이벤트로 비간섭 렌더링을 수행하고, 비디오 잘라내기/복원/삭제 시 `<video>` 스트림 잠금을 먼저 해제(`releaseVideoFileLock`)하고 `replaceFileSafeWindows`를 사용합니다.

### 원칙 7. 검증 및 운영 수칙 (Operational & Verification Rules)
1. **수정 전 현황 보고 및 승인 우선 (Report First & Ask Before Modifying)**:
   - 분석·질문·범위가 불명확한 요청에서는 임의로 코드·설정·영상 파일을 수정하지 않고 **(1) 현황/원인 분석 → (2) 수정 방안/대상 → (3) 수정 여부 확인**을 먼저 진행합니다. 사용자가 명시적으로 수정·실행을 승인한 뒤에는 계획을 따라 실행하고 검증합니다.
2. **대시보드 서버 에이전트 직접 실행 절대 금지**: `npm run dashboard`나 `scripts/dashboard-server.ts`는 항상 사용자가 직접 실행합니다.
3. **엔진/정제기 버그 우회용 `browse-plan.json` 임시방편 조작 금지**: 반드시 `actionRecorderService.ts`, `planSanitizer.ts`, `scripts/record.ts` 로직을 수정합니다.
4. **백그라운드 데몬 실행 금지 (`IsDaemon: false`)** 및 **프레임 단위 시각 검증**: 녹화/렌더링 테스트 후 프레임을 추출해 `read_file`로 직접 확인하고 임시 이미지는 즉시 삭제합니다.
5. **교차 파일 정합성 1:1 대조 및 실데이터·상호작용 검증 의무화 (No Syntax-Only Blind Reporting)**:
   - 다중 파일(`index.html` ↔ `style.css` ↔ `app.js`/`modules/*` ↔ `dashboard-server.ts` ↔ `src/services/*`) 수정 후 반드시 `read_file`과 검사를 통해 **CSS 클래스명, DOM `id`/`data-*` 속성명, API 요청/응답 키, 실제 JSON 스키마**를 1:1 전수 대조합니다.
   - `tsc --noEmit`·`node -c` 문법 검사만으로 완료 보고하지 않으며, 반드시 **실제 시나리오 데이터(`data/<slug>/`)를 주입한 실행 테스트 및 UI/시간 동기화(`updateVideoPlaybackSync`) 상호작용 검증** 실측 결과를 보고합니다.

---

## 4. 자주 쓰는 실행 명령어

```bash
# 1. 특정 시나리오 브라우저 녹화 실행 (주의: npm run dashboard 는 에이전트가 직접 실행 금지)
npx tsx scripts/record.ts <slug> --headless
npx tsx scripts/record.ts <slug> --headed

# 2. 줌/팬 편집 플랜 단독 재생성
python scripts/build-edit-plan.py data/<slug>/

# 3. 타입 검사, 문법 검사, 통합 헬스체크 및 전체 테스트 스위트
npx tsc --noEmit
node -c dashboard/app.js
npm run doctor
npm run doctor:fix
npm run test:core
npm run test:timeline
npm run test:update
npm run test:cli
npm run test:models
npm run test:scroll
npm run test:blur
npm run test:cut
npm run test:insert
npm run test:merge
npm run test:narration
npm run test:safety
```

---

## 5. 현재 프로젝트 상태

* **완료 상태**: `v0.4.7` 기준 `[1번]~[19번]` 마일스톤, 15개 ES 모듈 분해·`timeline-adapter.js` 시간축 단일화, 현대화 UI/UX 전면 개편 및 라이트 모드 완성도 개선, `🎯 영상 의도` & `용어·말투`, Tab 3 진행률 모니터(병합·제자리 탭 통합), 1·2차 전수 점검 보안·안정성 강화(35건), 내용 해시 TTS·호버 선노출·병합 컷 PTS 수정, 대본 재생성 블러 유지·본문 기준 블러 감지·플로팅 합치기 패널, 스포이드 엔터 고스트 클릭·`<textarea>`·지연 썸네일 오탐 대기 수정, 단일 GitHub Release·하이픈 파일명 일치·업데이트 모달 리디자인(`test:update` 6/6 · `test:core` 20/20 · `test:safety` 9/9), 일반 사용자 매뉴얼(`docs/USER_MANUAL.md`/`.html`), GitHub Actions Windows 릴리스 워크플로우(`.github/workflows/release.yml`) 구현·검증 완료 (상세 이력: [docs/CHANGELOG.md](docs/CHANGELOG.md)).
