import { join } from "node:path";
import { isolatedMapSdk } from "./isolated-map-sdk.mjs";

/** 홈 추천의 방문지와 지도에 표시할 같은 장소의 테스트 응답이다. */
export const mapPlace = { contentid: "22222", contenttypeid: "12", title: "안목 바다 전망대", mapx: "128.95", mapy: "37.77",
  addr1: "강원특별자치도 강릉시", areacode: "32", sigungucode: "1", overview: "강릉 해변의 전망대입니다." };

/** 강릉의 가상 좌표를 사용한다. 지도 SDK 오류 시험도 동일한 앱 경로에서 실행한다. */
export function masilMapPlugin(web, failure) {
  return isolatedMapSdk({ loader: join(web, "src/lib/naverMapSdk.ts"), position: { latitude: 37.7645, longitude: 128.943 }, failure });
}

/** 지도에서 선택한 가상 장소와 상세, 근처와 체류 기록에 필요한 읽기만 제공한다. */
export const mapQueries = {
  Festivals: { festivals: [] },
  PlacePhotos: { placePhotos: [] },
  PlaceStaySummary: { placeStaySummary: { averageActualStayMinutes: null, visitCount: 0, lastVisitedAt: null } },
};

export function mapReadMocks(serviceKey) {
  const place = mapPlace;
  const query = { serviceKey, MobileOS: "ETC", MobileApp: "RouteOne", _type: "json" };
  const read = (operation, params, item = []) => ({
    url: "/tour-api/B551011/" + operation + "?" + new URLSearchParams({ ...query, ...params }),
    json: { response: { header: { resultCode: "0000" }, body: { items: { item }, totalCount: item.length } } },
  });
  const trend = "TatsCnctrRateService/tatsCnctrRatedList";
  const detail = { contentId: place.contentid };
  return [
    ...["12", "39"].flatMap(contentTypeId => [
      read("KorService2/areaBasedList2", { numOfRows: 200, pageNo: 1, arrange: "Q", lDongRegnCd: "51", lDongSignguCd: "150", contentTypeId },
        contentTypeId === place.contenttypeid ? [place] : []),
      read("KorService2/locationBasedList2", { pageNo: 1, numOfRows: 12, arrange: "E", mapX: place.mapx, mapY: place.mapy, radius: 6000, contentTypeId }),
    ]),
    read(trend, { pageNo: 1, numOfRows: 2000, areaCd: "51", signguCd: "51150" }),
    read(trend, { pageNo: 1, numOfRows: 40, areaCd: "51", signguCd: "51150", tAtsNm: place.title }),
    read("KorService2/detailCommon2", { ...detail, numOfRows: 10, pageNo: 1 }, [place]),
    read("KorService2/detailImage2", { ...detail, imageYN: "Y", numOfRows: 50, pageNo: 1 }),
    read("KorService2/detailIntro2", { ...detail, contentTypeId: "12", numOfRows: 10, pageNo: 1 }),
    read("KorService2/detailPetTour2", { ...detail, numOfRows: 100, pageNo: 1 }),
    read("KorService2/detailInfo2", { ...detail, numOfRows: 100, pageNo: 1, contentTypeId: "12" }),
  ];
}

const path = "/home/map";
const canvas = '.naver-map-root canvas[data-storyboard-simulation="map gps"]';
const gps = 'button[aria-label="현재 위치로 이동"]:enabled';
const marker = '.naver-map-root button[aria-label="' + mapPlace.title + '"]';
const sdkError = 'text=/지도를 불러오지 못했어요/';

/** 실제 화면의 준비 기준과 의도적으로 SDK 로드가 실패한 경우의 기대 메시지를 구분한다. */
export function mapReadiness(failure) {
  return failure ? { path, visible: [sdkError], hidden: [canvas] } : {
    path, visible: [canvas, gps], hidden: ['text=/Failed to fetch|지도를 표시할 수 없어요|지도를 불러오지 못했어요|지도를 준비하지 못했어요/'],
  };
}

/** 앱의 실제 컨트롤로 지도 진입, 지도 이동, 검색과 장소 상세를 재현한다. */
export const mapFlows = [
  ["/home", '.masil-tabs a[href^="/home/map"]', "지도 탭 열기", { url: path + "?area=gangwon&region=all", primaryTab: true, visible: [marker, gps] }],
  [path, gps, "지도에서 현재 위치로 이동", { visible: [canvas + '[data-state="position"]'] }],
  [path, 'button[aria-label="장소 검색 열기"]', "지도에서 장소 검색 열기",
    { visible: ['input[aria-label^="강릉 명소"]', 'button[aria-label="검색 닫기"]'] }],
  [path, 'button[aria-label="지도 사용법"]', "지도 사용법 열기", { visible: ['dialog[open] h2:text-is("지도 사용법")'] }],
  [path, 'button[aria-expanded="false"]:has-text("목록 펼치기")', "지도 장소 목록 펼치기",
    { visible: ['button[aria-expanded="true"]:has-text("강릉 장소")', 'button:has-text("' + mapPlace.title + '")'] }],
  ...["관광지", "음식점", "카페", "축제"].map(label => {
    const filter = ':has(> span:text-is("' + label + '"))';
    const selected = 'button[aria-pressed="true"]' + filter;
    return [path, 'button[aria-pressed="false"]' + filter, "지도에서 " + label + "만 보기",
      label === "관광지" ? { visible: [selected, marker] } : { visible: [selected], hidden: [marker] }];
  }),
  [path, 'button[aria-label="알림함 열기"]', "지도에서 알림함 열기", { url: "/notifications", visible: ['h1:text-is("알림함")'] }],
  [path, marker, "지도 마커에서 장소 열기", { visible: ['h2:text-is("' + mapPlace.title + '")'] }, ["PlacePhotos", "PlaceStaySummary"]],
];
