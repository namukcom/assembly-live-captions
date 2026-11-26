# 국회 생중계 자막

국회 위원회 생중계 자막을 수집하는 웹 서비스입니다. PC·모바일 브라우저에서 오늘 방송을 보거나 날짜와 위원회로 저장 자막을 찾을 수 있습니다. 자막 검색과 TXT 다운로드를 지원합니다.

서비스 주소는 [soju.day](https://soju.day)입니다. 이 문서는 저장소의 현재 소스를 기준으로 작성했습니다. 운영 반영 여부는 [GitHub Actions](https://github.com/namukcom/assembly-live-captions/actions/workflows/deploy.yml)에서 확인할 수 있습니다.

## 문서 안내

| 문서 | 내용 |
| --- | --- |
| [사용자 안내](SITE_INTRO.md) | On Air·Playback, 자막·오디오·영상, 검색·다운로드, 전체화면 |
| [설치와 운영](DEPLOY.md) | 실행 설정, 네트워크·HTTPS, 수집 상태 확인, 업데이트·데이터 보존 |
| [GitHub 작업과 자동 배포](GITHUB_DEPLOY.md) | GitHub 검증, `main` 배포 조건, 실패 대응 |

## On Air와 Playback

- **On Air**에서 오늘의 방송 편성과 실시간 자막을 확인합니다. 채널 목록은 기본 30초마다 갱신합니다. 자막·오디오·영상은 개별 스위치로 제어하며, 오디오와 영상을 전환하면 이전 재생기의 연결과 버퍼를 정리합니다.
- **Playback**은 저장 자막을 읽는 화면입니다. `날짜별`에서는 날짜를 먼저 고른 뒤 그날 자막이 있는 위원회를 선택합니다. `위원회별`에서는 위원회를 먼저 고른 뒤 자막이 저장된 날짜를 최신순으로 봅니다. 날짜에는 한국 시간 기준 요일이 표시되고, 기록의 안건명이 함께 표시됩니다.
- 같은 위원회에서 자정 전후로 자막 간격이 3시간 미만이면 시작일의 기록으로 이어집니다. 3시간 이상 자막이 없거나 편성 정보에서 새 회의가 확인되면 다음 날 기록으로 분리합니다. 이어진 자막에는 실제 한국 날짜와 시각이 표시되며, TXT에도 같은 범위가 포함됩니다.
- 탐색 방식이 바뀌어도 선택한 날짜와 위원회가 유효하면 그 기록을 유지합니다. 안건이 여러 개면 선택 목록에 첫 제목과 나머지 안건 수를, 기록을 열면 전체 제목을 표시합니다. 제목이 없는 기록도 `안건명 없음`으로 열 수 있습니다.
- **검색**은 열린 날짜·위원회의 자막에 적용됩니다. 검색어를 강조하고 `이전`·`다음`으로 결과를 이동합니다. 결과를 누르거나 `문맥 보기`를 선택하면 앞뒤 자막을 함께 읽을 수 있습니다. TXT는 해당 기록의 문장별 최신본과 5분 단위 시간 구분선을 담습니다.
- **영상 도구**는 자동·수동 화질, 전체화면 자막, 지원 기기의 PIP와 가로 보기를 제공합니다. 실시간 자막 수신 중 약 3.5초간 조작이 없으면 상·하단 도구가 숨겨집니다. `화면 켜두기`와 다크·라이트 테마도 선택할 수 있습니다.

## 무엇을 저장하나요?

서버는 브라우저 접속 여부와 관계없이 국회 자막 WebSocket에 연결해 확정 자막과 수정본의 문장별 최신본을 SQLite에 저장합니다. 위원회 이름과 확보한 날짜별 안건명도 보관합니다. 초안은 On Air에서 표시 방식에 따라 볼 수 있으며, 중단·종료 진단에는 제한된 초안 표본을 남깁니다.

감사 중지·정회 중에는 기존 자막 연결을 유지해 늦게 오는 확정본을 받습니다. 속개 시 연결을 재사용하며, 실제 종료·편성 변경·다른 채널의 주소 사용을 확인하면 정리합니다. 영상·음성은 On Air에서 브라우저가 국회 원본 HLS 주소로 직접 재생합니다.

**재접속 시 서버에 저장된 새 문장과 수정본을 복구합니다.** 문장 ID와 변경 순번을 따로 관리해 이미 화면에 있던 문장의 수정본도 반영할 수 있습니다. 과거 기록의 범위는 서버가 원본에 연결해 받은 확정 자막으로 제한됩니다.

## 빠른 실행

Node.js 22.13 이상이 필요하며 Dockerfile과 GitHub Actions는 Node.js 24를 사용합니다. 별도 npm 의존성 설치나 프런트엔드 빌드는 없습니다.

```sh
node --test
node server.mjs
```

브라우저에서 `http://localhost:3000`에 접속합니다. 기본 바인딩은 `0.0.0.0:3000`, DB는 `data/captions.sqlite`입니다. HTML 파일만 직접 열거나 정적 호스팅에 올리면 API가 없어 동작하지 않습니다.

Docker 실행은 다음과 같습니다. 현재 Compose는 외부 네트워크 `proxy`를 사용하므로 먼저 준비해야 합니다.

```sh
docker network inspect proxy
# 네트워크가 없는 경우에만 실행
docker network create proxy
cp .env.example .env
docker compose config
docker compose up -d --build --remove-orphans
```

기존 설치를 업데이트할 때는 [운영 절차](DEPLOY.md)를 먼저 확인하세요. 같은 Compose 프로젝트와 데이터 볼륨을 유지해야 합니다.

구형 SQLite 스키마를 정규화할 때 서버는 기존 DB의 백업 파일을 만든 뒤 변환합니다. 변경 순번 지원은 기존 자막 테이블에 컬럼과 인덱스를 추가해 적용합니다.

## 설정

| 변수 | 기본값 | 적용 위치 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Node 직접 실행의 수신 주소 |
| `PORT` | `3000` | Node 직접 실행의 수신 포트 |
| `DATA_FILE` | `data/captions.sqlite` | Node 직접 실행의 DB 경로; Docker는 `/data/captions.sqlite` |
| `CAPTION_PORT` | `3000` | Compose가 호스트에 공개하는 포트 |
| `BROADCAST_LIST_URL` | 국회 `live_list.asp` 주소 | 직접 실행·Compose |
| `CHANNEL_REFRESH_MS` | `30000` | 직접 실행·Compose의 서버 목록 갱신 간격 |
| `GA_MEASUREMENT_ID` | 직접 실행에서는 빈 값 | 분석 ID; Compose에는 공개 기본 ID가 설정됨 |
| `GA_HOSTNAME` | `soju.day` | 분석 태그가 동작할 호스트명 |

Compose용 `.env.example`에는 포트·방송 목록·갱신 주기가 있습니다. 현재 Compose의 GA 값은 `compose.yaml`에 직접 지정되어 있으므로 분석 설정은 해당 파일을 수정합니다. `GA_MEASUREMENT_ID: ""`이면 분석을 끕니다. 브라우저 호스트명이 `GA_HOSTNAME`과 일치할 때만 태그가 실행됩니다.

`node server.mjs`는 `.env`를 자동으로 읽지 않습니다. 직접 실행에서는 셸 환경변수를 지정하거나 `node --env-file=설정파일 server.mjs`를 사용합니다. 직접 실행 포트는 `PORT`이며 Compose의 `CAPTION_PORT`와 다릅니다.

## 구성

| 파일 | 역할 |
| --- | --- |
| `server.mjs` | 정적 파일, Playback 목록, 자막 조회·TXT·SSE, 채널·원본 재생 주소 API |
| `captions.html`, `client.mjs` | On Air·Playback 화면, 원본 WebSocket 수신, 저장 자막 복구, 검색 |
| `audio.mjs`, `media.mjs`, `adaptive-video.mjs`, `hls-variants.mjs` | 오디오·영상 전환, 브라우저 자동 화질, 전체화면·PIP·자막 |
| `lib/broadcast-config.mjs`, `lib/channel-manager.mjs` | 방송 목록·주소와 채널별 수집기 관리 |
| `lib/collector.mjs`, `lib/store.mjs` | 원본 WebSocket 수집, SQLite 저장, 위원회·안건과 변경 순번 관리 |
| `lib/caption-format.mjs` | 자막·날짜 처리 |
| `tests/` | 수집·저장·Playback 탐색·재접속·검색·미디어 회귀 검사 |

## 주요 조회 API

| 경로 | 용도 |
| --- | --- |
| `/api/channels` | 오늘 채널 및 재생 주소 |
| `/api/playback`, `/api/playback?date=YYYY-MM-DD` | 자막이 저장된 날짜, 날짜별 위원회와 안건 |
| `/api/playback?group=channel`, `/api/playback?channel=ID` | 저장 기록이 있는 위원회, 위원회별 날짜와 안건 |
| `/api/captions?channel=ID&date=YYYY-MM-DD` | 채널·날짜별 자막. `playback=1`은 회의 시작일 기준으로 조회합니다. 전체 기록 페이지에는 `after`, 재접속 복구에는 `since`를 사용합니다. |
| `/api/events`, `/api/export` | SSE 재전송, 채널·날짜별 TXT 저장. TXT에도 `playback=1`을 사용할 수 있습니다. |
| `/api/status`, `/healthz` | 서버 응답과 수집 상태 확인 |

## 현재 제한과 확인 사항

- HLS.js 환경에서 국회가 화질별 주소를 제공하면 자동 화질은 480p·720p·1080p 중 제공되는 가장 높은 화질에서 시작합니다. 연결 오류·버퍼 부족·대역폭 저하 등에 따라 한 단계씩 낮춥니다. 기본 HLS 환경에서는 재생 중 현재 원본 주소를 유지하며, 사용자가 화질을 직접 선택할 수 있습니다.
- 영상·음성 싱크 문제는 확인 중입니다. 실시간 영상과 자막은 별도 경로로 전송되어 화면에 나타나는 시각이 다를 수 있습니다.
- 전체화면·가로 방향 고정·PIP·화면 켜두기·백그라운드 오디오는 브라우저와 기기 조건에 따라 달라집니다. 전체화면 자막은 PIP 창에 포함되지 않습니다.
- `node --test`로 자동 회귀 검사를 실행합니다. 실제 방송 수신과 기기별 재생은 운영 환경에서 각각 확인합니다.
- 웹 서버와 자막 수집기는 같은 프로세스에서 실행됩니다. 방송 중 배포하면 수집 공백이 생길 수 있으므로 가능한 한 모든 채널 방송 종료 후 진행합니다.

## 라이선스

이 프로젝트의 소스 코드는 [MIT 라이선스](LICENSE)로 배포됩니다.
