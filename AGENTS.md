# getCaption 개발 지침

## Codex와 Gemini 협업

`agy`의 Gemini 4 Hydrogen Medium을 참여시키되, 검토 목적이 같은 요청을 반복하지 않는다. Codex는 사용자 요구, 작업 트리와 실행 결과를 확인하고 변경을 통합한다. Gemini는 독립적으로 구현 대안, 실패 조건, 테스트 초안을 제안한다.

| 단계 | Gemini에 맡길 일 | Codex가 확인할 일 |
| --- | --- | --- |
| `Plan` | 인터페이스나 상태 전환처럼 설계 선택이 있는 변경에서 접근 방식 하나와 주요 실패 조건을 제안한다. | 요구사항과 기존 호출 경로를 확인한다. 재현 방법이 분명한 버그는 `Test`부터 시작한다. |
| `Test` | 현재 소스와 테스트 픽스처에서 실행할 수 있는 회귀 테스트 하나를 작성한다. | 수정 전 의도한 이유로 실패하고 수정 후 통과하는지 확인한다. 제안이 기존 테스트로 검증되면 해당 실행 결과를 사용한다. |
| `Review` | 관련 diff와 실행 결과를 보고 남아 있는 문제를 최대 두 가지 제시한다. | 문제를 직접 재현하거나 코드에서 근거를 확인한 뒤 반영한다. |

리뷰를 기다리는 동안 관련 코드와 기존 테스트를 확인하는 등 독립적인 작업을 진행한다. 후속 요청은 앞서 확인한 이슈나 실제 테스트 실패에 초점을 맞춘다. 제안의 근거가 부족하면 검증 결과에 그 한계를 남긴다. 단순 문구 변경은 필요한 검증만 진행한다.

`scripts/agy-review.ps1`은 명시한 파일의 줄 범위, 선택한 파일의 `HEAD` 대비 diff, 짧은 테스트 결과를 전달한다. `-Preview`로 전달할 내용을 로컬에서 먼저 확인할 수 있다. 환경 파일, SSH 키, 토큰, 운영 DB와 로그, 자막 본문은 입력에서 제외한다. CLI가 Windows 자격 증명이나 네트워크에 접근할 권한이 필요한 경우 실행 권한을 요청한다. 호출이 막히거나 응답이 끊기면 확인한 결과를 바탕으로 작업을 계속하고 남은 검토 범위를 기록한다.

```powershell
& .\scripts\agy-review.ps1 `
  -Phase Test `
  -Task 'Draft a regression for Playback caption loading after a channel switch.' `
  -Excerpt @('client.mjs:414-445', 'tests/client.test.mjs:194-218')

& .\scripts\agy-review.ps1 `
  -Phase Review `
  -Task 'Review Playback archive discovery and history access.' `
  -DiffPath @('server.mjs') `
  -Evidence 'The HTTP test covers a channel absent from the live list.'
```

## 검증

- 영향을 받는 `tests/*.test.mjs`를 먼저 실행하고 마지막에 `node --test`를 실행한다.
- 브라우저 동작이 바뀌면 로컬 테스트 데이터로 실제 사용자 흐름을 확인한다.
- 결과에는 Gemini가 제안한 내용, 실제로 반영한 변경, 실행한 테스트 결과를 남긴다.
