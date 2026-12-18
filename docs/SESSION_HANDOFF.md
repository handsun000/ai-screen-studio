# Screen Demo Studio — 세션 인계 메모 (Session Handoff)

> 새 대화창에서 바로 작업을 이어갈 수 있도록 현재 Git 상태, 완료 내역 및 다음 권장 작업을 정리한 문서입니다.

---

## 1. 현재 Git 및 브랜치 상태 (2026-12-18 기준)

* **배포 버전**: `v0.4.0` (`package.json`, `package-lock.json`, 태그 `v0.4.0`)
* **브랜치**: `groupware` ↔ `main` 동기화 및 `origin` 푸시 완료
* **GitHub Releases**: `.github/workflows/release.yml`에서 `v*` 태그 푸시 시 Windows NSIS 인스톨러(`Screen Demo Studio Setup <version>.exe`) 자동 빌드·게시
* **로컬 전용 시나리오 데이터**: `data/` 아래 로컬 작업/녹화 데이터는 커밋에서 제외

---

## 2. v0.4.0 주요 완료 요약

1. **프론트엔드 모듈 분해 & 시간축 단일화**: `dashboard/app.js` → 15개 ES 모듈 분리, `timeline-adapter.js` ↔ `FrameMapper.ts` 동치성 검증, `test:core` `[14/14]` AST/DOM ID 계약 가드 구축.
2. **스튜디오 P1 UI/UX 고도화**: 3개 탭 버튼 위계 정리 및 클리핑 해소, 타임라인 플레이헤드 핸들·시간 배지, 자막 위치/정렬/크기/색상/투명도/안전영역 커스터마이징 및 설정 초기화, 20분급 시나리오 분할 리사이즈 최적화.
3. **`🎯 영상 의도` End-to-End & `용어·말투` 드로어**: `browse-plan.json` ↔ `narration.json` 의도 동기화, 목적 칩 4종, `용어·말투` 치환표·규칙 UI.
4. **Tab 3 `녹화 진행 현황` 모니터 개편**: 5단계 진행 카드·소요 시간·4단계 `건너뜀` 정확 표시, 실시간 진행 내역 피드, 완료 결과 요약 카드, 실패 시 자동 펼침/스크롤 상세 로그 드로어.
5. **문서 & 배포 파이프라인**: `README.md` 전면 개편, `.github/workflows/release.yml` 추가 및 로컬 `dist/` 인스톨러 빌드 검증 완료.
