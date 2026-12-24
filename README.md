# builder-evaluator-kit

Claude Code로 앱을 만들 때 쓰는 **빌더/평가자 방식**을 그대로 설치해 쓰는 플러그인 묶음입니다.
메인 대화는 조정자로서 설계·단계 나누기·커밋만 하고, 구현은 빌더 서브에이전트, 검증은 독립 평가자 서브에이전트가 맡습니다.
여러 앱을 만들며 고쳐 온 규칙(작업 단위 크기, 인계 파일, 스크린샷·캐시로 새는 토큰 줄이기, 한도가 찰 때 정리)이 스킬과 에이전트 정의에 들어 있습니다.

## 왜 나누나

- 만든 쪽이 스스로 채점하면 놓칩니다. 독립 평가자가 저장 데이터 유실, 화면을 열 때마다 값이 다시 계산되는 문제, 경계값 테스트 누락을 잡았습니다.
- 평가자도 테스트가 흉내 내지 못하는 상호작용(키보드, 회전, 권한)은 놓칩니다. 그래서 체크리스트에 "상호작용 항목"을 따로 둡니다.
- 서브에이전트 비용은 대부분 긴 컨텍스트에서 나옵니다. 스크린샷 누적과 오래 쉰 에이전트에 이어 맡기기가 주범이었고, 이를 막는 규칙이 들어 있습니다.

## 들어 있는 것

**`app-build` 플러그인**

| 종류 | 이름 | 하는 일 |
|---|---|---|
| 스킬 | `/app-build:build` | 조정자 절차: 프로필·위험도 정하기, 작업 단위 쪼개기, 재평가 기준, 토큰 절감 규칙, 안드로이드·PC·웹 프로필 |
| 스킬 | `/app-build:limit-wrapup` | 5시간 한도가 차기 전에 결정을 파일로 옮기고, 논의를 저장하고, 압축 |
| 스킬 | `/app-build:save` | 대화를 번호 붙은 md로 폴더에 누적 저장 |
| 에이전트 | `app-build:builder` | 작업 단위 하나 구현, verify.ps1 통과, 인계 파일 작성(기본 소네트) |
| 에이전트 | `app-build:evaluator` | 체크리스트 직접 확인, 가벼운 변이 검증, 판정 파일 작성(조정자와 같은 모델) |
| 에이전트 | `app-build:haiku-worker` | 형식 변환 같은 기계적 작업을 하이쿠로 싸게 처리 |
| 양식 | `skills/build/templates/` | 설계.md, 결정.md, 보고.md, handoff.md, eval.md, 폰-확인.md, verify.ps1 |

**`limit-guard` 플러그인** (Claude 데스크톱 앱 전용)
- 5시간 한도 90%: 알림, 일하던 세션에 한도정리 안내, 새 서브에이전트 거절(haiku-worker는 허용)
- 95%: 서브에이전트는 인계·판정 파일 쓰기와 읽기, `git status`/`git diff`만 가능
- `compact_after_turn` 도구: 턴이 끝난 뒤 대화를 압축

## 설치

필요한 것: Claude 데스크톱 앱(limit-guard는 앱에 딸린 Claude Code 2.1.295 이상의 모드 기능을 씁니다).

대화창에서:

```text
/plugin marketplace add WarmblanketColdfeet/builder-evaluator-kit
/plugin install app-build@builder-evaluator-kit
/plugin install limit-guard@builder-evaluator-kit
```

설치 뒤 **새 대화**를 열면 스킬과 에이전트가 보입니다. 이미 열린 대화는 `/reload-plugins`를 입력합니다.

## 쓰는 법

1. 앱 저장소 폴더에서 대화를 열고 "새 앱 만들자"처럼 말하거나 `/app-build:build`를 부릅니다.
2. Claude가 `docs/설계.md` 맨 위에 프로필(안드로이드 / PC·웹)과 위험도(높음 / 보통 / 낮음)를 적고, 단계표와 체크리스트를 씁니다.
3. M0에서 양식의 `verify.ps1`을 저장소 루트에 복사하고 맨 위 "앱마다 채울 곳"(단계별 명령, 금지 패턴, 스크린샷 폴더)을 채웁니다.
4. 이후 단계마다 Claude가 빌더 → 평가자 → 커밋을 돌립니다. 평가가 3회 넘게 불합격하면 멈추고 알려 줍니다.
5. 자리를 비웠다 돌아오면 마지막 글만 읽으면 됩니다. 정해 줄 것, Claude가 대신 정한 것, 알아 둘 문제를 `docs/보고.md`에 모았다가 끝에 다시 보여 줍니다.
6. 실제 기기에서만 보이는 문제는 `docs/폰-확인.md`에 쌓입니다. 이것만은 사람이 직접 확인해야 합니다.

## 업데이트

```text
/plugin marketplace update builder-evaluator-kit
```

새 버전은 플러그인 `version`이 올라갔을 때만 받아집니다. `/plugin`의 Marketplaces에서 자동 업데이트를 켤 수도 있습니다.

## 알아 둘 점

- Windows 기준으로 다듬었습니다. `verify.ps1`과 에이전트의 "Windows에서" 규칙(conhost, gradle 파이프, WMI)은 다른 OS에서는 바꾸거나 빼세요.
- 규칙 속 숫자(호출 60번, 50분, 컨텍스트 30만, 캐시 60분)는 작성자의 사용 기록에서 잡은 기본값입니다. 환경에 따라 조정하세요.
- 플러그인으로 설치한 스킬과 에이전트는 이름 앞에 `app-build:`가 붙습니다. 직접 부를 때는 붙여서 씁니다.
- limit-guard가 쓰는 데스크톱 앱 모드 기능은 초기 접근 단계라 앱 업데이트 뒤 바뀔 수 있습니다.
- 한도정리 스킬은 데스크톱 앱의 세션 관리 도구(`get_usage`, `list_sessions`, `send_message`)를 씁니다.
