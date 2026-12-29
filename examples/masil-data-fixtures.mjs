/** 목록 제목만으로 수집을 승인하지 않고 실제 항목과 빈 안내를 각각 검사한다. */
export const variantMarkers = {
  LikedSharedRouteConnection: {
    populated: [
      'article:has-text("스토리보드 테스트 해변") button.like-action[aria-pressed="true"]',
      'article:has-text("영금정") button.like-action[aria-pressed="true"]',
    ],
    empty: ['[role="status"] p:text-is("아직 좋아요한 여행이 없어요")'],
    loading: ['[data-shared-feed="liked"] > [aria-busy="true"]:has(> article[aria-hidden="true"])'],
    error: [
      '[data-shared-feed="liked"] p:text-is("좋아요한 여행을 불러오지 못했어요.")',
      '[data-shared-feed="liked"] button:text-is("다시 시도")',
    ],
  },
  MyRouteHistoryConnection: {
    populated: ['article.history-album-entry:has-text("강릉 여행")', 'article.history-album-entry:has-text("속초 여행")'],
    empty: ['[role="status"] p:text-is("아직 여행 기록이 없어요")'],
  },
  NotificationInbox: {
    populated: [
      'button[id^="notification-route-review:"]:has-text("강릉 여행, 무사히 잘 마쳤네요")',
      'button[id^="notification-route-review:"]:has-text("속초 여행, 무사히 잘 마쳤네요")',
    ],
    empty: ['[role="status"] p:text-is("아직 받은 알림이 없어요")'],
  },
  BlockedUsers: {
    populated: ['li span:text-is("별빛산책")', 'li span:text-is("초록여름")'],
    empty: ['[role="status"] p:text-is("차단한 사용자가 없어요")'],
  },
  NotificationSettings: {
    populated: [
      'button[aria-controls="festival-region-settings"]:has-text("2곳 알림 중"):has-text("강릉"):has-text("속초")',
      'button[role="switch"][aria-checked="true"]:has-text("여행 기록 알림")',
    ],
    empty: [
      'button[aria-controls="festival-region-settings"]:has-text("지역을 선택해 축제 소식 받기")',
      'button[role="switch"][aria-checked="false"]:has-text("여행 기록 알림")',
    ],
  },
};

const gangneung = { regionCode: "51150", regionLabelKey: "32:1", address: "강원특별자치도 강릉시" };
const sokcho = { regionCode: "51210", regionLabelKey: "32:5", address: "강원특별자치도 속초시" };
const lastPage = () => ({ hasNextPage: false, endCursor: null });

/** 당일치기 여행의 공개 카드와 개인 기록에 공통으로 쓰이는 RouteSummaryFields. */
function summary(id, region, date, count) {
  const startedAt = date + "T01:00:00.000Z";
  const completedAt = date + "T06:00:00.000Z";
  return {
    id, sourceRouteId: null, countryCode: "KR", primaryRegionCode: region.regionCode,
    primaryRegionLabelKey: region.regionLabelKey, tripDays: 1, travelStartDate: date, travelEndDate: date,
    dailyStartMinutes: 600, scheduleEndMinutes: 900, status: "COMPLETED", totalStopCount: count,
    completedStopCount: count, startedAt, completedAt, startLocation: null, createdAt: startedAt, updatedAt: completedAt,
  };
}

/** 다른 작성자의 공개 여행 상세에서 개인 여행 전용 위치 인증 필드를 제외한다. */
function likedTrip(id, region, date, places, displayName, likeCount) {
  const route = historyTrip(id, region, date, places);
  const stops = route.stops.map(({ verificationLat, verificationLng, verificationAccuracyMeters, ...stop }) => stop);
  return {
    ...route, visibility: "PUBLIC", sharedAt: route.completedAt, shareTags: ["강원", "당일치기"],
    isMine: false, likedByMe: true, likeCount, saveCount: 0, owner: { id: id + "-author", displayName, avatarUrl: null },
    days: [{ ...route.days[0], stops }], stops,
  };
}

/** 좋아요 목록과 상세 조회에 같은 여행 ID, 작성자와 방문 순서를 사용한다. */
export function likedRouteDetails() {
  return [
    likedTrip("storyboard-public", gangneung, "2026-11-15", [["스토리보드 테스트 해변", 37.8, 128.9]], "바다산책", 12),
    likedTrip("storyboard-public-sokcho", sokcho, "2026-10-10", [["영금정", 38.2114, 128.6014], ["동명항", 38.209, 128.5989]], "파도수첩", 8),
  ];
}

/** 카드에는 LikedSharedRouteConnection이 선택한 방문지 필드만 남긴다. */
function likedCard({ days, stops, ...route }) {
  return { ...route, stops: stops.map(({ id, visitStatus, visitedAt, place }) => {
    const { contentId, contentTypeId, title, imageUrl, address, categoryLabel, categoryName, regionCode, regionLabelKey } = place;
    return { id, visitStatus, visitedAt, place: {
      contentId, contentTypeId, title, imageUrl, address, categoryLabel, categoryName, regionCode, regionLabelKey,
    } };
  }) };
}

/** 날짜와 방문 순서가 일치하도록 일차 상세와 여행 전체 목록에 동일한 방문 기록을 넣는다. */
function historyTrip(id, region, date, places) {
  const route = summary(id, region, date, places.length);
  const dayId = id + "-day";
  const stops = places.map(([title, lat, lng], index) => {
    const visitedAt = index ? route.completedAt : route.startedAt;
    return {
      id: id + "-stop-" + (index + 1), routeId: id, dayId, order: index + 1, visitStatus: "VISITED", visitedAt,
      place: { ...region, provider: "CUSTOM", title, lat, lng, contentId: null, contentTypeId: null, externalId: null,
        categoryLabel: "관광지", categoryName: "관광지", categoryCode1: null, categoryCode2: null, categoryCode3: null,
        notificationRadiusMeters: null, verificationRadiusMeters: null, imageUrl: null },
      stayMinutes: 60, travelMinutesFromPrevious: index ? 25 : null, memo: null, verificationStatus: "MANUAL",
      verifiedAt: visitedAt, verificationLat: null, verificationLng: null, verificationAccuracyMeters: null,
      verificationPhotoImageId: null, verificationPhotoUrl: null, verificationPhotoPublicationConsent: null,
      verificationPhotoPublishedAt: null, verificationPhotoPublicationStatus: null, verificationPhotoRecordId: null,
      verificationPhotoReportedByMe: false, checkedInAt: null, checkedOutAt: null, actualStayMinutes: null, visitTimeEditedAt: null,
    };
  });
  return {
    ...route, visibility: "PRIVATE", sharedAt: null, shareTags: [], isMine: true, likedByMe: false, likeCount: 0, saveCount: 0,
    days: [{ id: dayId, routeId: id, dayIndex: 1, date, plannedStartMinutes: route.dailyStartMinutes,
      startedAt: route.startedAt, startLocation: null, stops }], stops,
  };
}

/** 이전에 읽은 알림만 제공해 알림함을 열 때 일괄 읽음 요청이 발생하지 않도록 한다. */
function reviewNotification(route, routeTitle) {
  const availableAt = route.travelEndDate + "T07:00:00.000Z";
  const readAt = route.travelEndDate + "T08:00:00.000Z";
  const deadline = new Date(route.travelEndDate + "T14:59:00.000Z");
  deadline.setUTCDate(deadline.getUTCDate() + 7);
  return {
    id: route.id + "-review", notificationKey: "route-review:" + route.id, type: "ROUTE_REVIEW",
    routeReviewKind: "COMPLETED", routeId: route.id, routeTitle, dayId: route.days[0].id, routeDayIndex: 1,
    routeStartAt: null, stopId: null, placeTitle: null, correctionDeadlineAt: deadline.toISOString(),
    festivalKind: null, regionCode: null, regionLabel: null, dateKey: null, festivalRegionCodes: [],
    festivalIds: [], festivalTitles: [], festivalStartDates: [], festivalEndDates: [],
    availableAt, readAt, createdAt: availableAt, updatedAt: readAt,
  };
}

/** 로그인 이후 다섯 조회에 사용할 합성 응답을 실행마다 새로 만든다. */
export function populatedReadMocks() {
  const coast = historyTrip("storyboard-history-gangneung", gangneung, "2026-11-21",
    [["경포호", 37.7971, 128.9039], ["안목해변", 37.7712, 128.9487]]);
  const lake = historyTrip("storyboard-history-sokcho", sokcho, "2026-10-17",
    [["청초호", 38.1934, 128.5889], ["아바이마을", 38.2022, 128.5942]]);
  return {
    NotificationInbox: { unreadNotificationCount: 0, notificationInbox: {
      items: [reviewNotification(coast, "강릉 여행"), reviewNotification(lake, "속초 여행")], pageInfo: lastPage(),
    } },
    NotificationSettings: { notificationSettings: {
      festivalEnabled: true, festivalRegionCodes: [gangneung.regionCode, sokcho.regionCode],
      routeStartEnabled: true, routeReviewEnabled: true, routeArrivalEnabled: false,
      createdAt: lake.startedAt, updatedAt: coast.completedAt,
    } },
    BlockedUsers: { blockedUsers: [
      { id: "storyboard-blocked-1", displayName: "별빛산책", avatarUrl: null },
      { id: "storyboard-blocked-2", displayName: "초록여름", avatarUrl: null },
    ] },
    LikedSharedRouteConnection: { likedRouteConnection: { nodes: likedRouteDetails().map(likedCard), pageInfo: lastPage() } },
    MyRouteHistoryConnection: { myRouteHistoryConnection: { nodes: [coast, lake], pageInfo: lastPage() } },
  };
}

/** 오늘 방문을 마친 장소와 다음 목적지, 아직 시작하지 않은 여행을 함께 제공한다. */
export function scheduledTrips(now = new Date()) {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const key = date => new Intl.DateTimeFormat("sv-SE").format(date);
  const current = historyTrip("storyboard-current", gangneung, key(now),
    [["강릉 바다공원", 37.8, 128.9], ["강릉 솔숲", 37.81, 128.91]]);
  const upcoming = historyTrip("storyboard-next", sokcho, key(tomorrow), [["속초 해변", 38.19, 128.6]]);
  for (const trip of [current, upcoming]) {
    const active = trip === current;
    const startedAt = active ? new Date(now.getTime() - 3600000).toISOString() : null;
    Object.assign(trip, { status: active ? "ACTIVE" : "DRAFT", startedAt, completedAt: null,
      createdAt: new Date(now.getTime() - 86400000).toISOString(), updatedAt: now.toISOString(), completedStopCount: active ? 1 : 0 });
    trip.days[0].startedAt = startedAt;
    Object.assign(trip.stops.at(-1), { visitStatus: "PENDING", visitedAt: null, verificationStatus: "NONE", verifiedAt: null });
  }
  const visitedAt = new Date(now.getTime() - 1800000).toISOString();
  Object.assign(current.stops[0], { visitedAt, verifiedAt: visitedAt, checkedInAt: current.startedAt,
    checkedOutAt: visitedAt, actualStayMinutes: 30 });
  return [current, upcoming];
}
