import assert from "node:assert/strict";
import test from "node:test";
import { populatedReadMocks, scheduledTrips, variantMarkers } from "../examples/masil-data-fixtures.mjs";

test("Masil read fixtures link completed trips to read notifications and never request another page", () => {
  const mocks = populatedReadMocks();
  const trips = mocks.MyRouteHistoryConnection.myRouteHistoryConnection;
  const inbox = mocks.NotificationInbox.notificationInbox;
  assert.equal(mocks.NotificationInbox.unreadNotificationCount, 0);
  assert.equal(inbox.items.length, trips.nodes.length);
  assert.ok(inbox.items.length >= 2);
  for (const item of inbox.items) {
    assert.ok(item.readAt && item.correctionDeadlineAt);
    const trip = trips.nodes.find(({ id }) => id === item.routeId);
    assert.equal(trip.status, "COMPLETED");
    assert.equal(trip.isMine, true);
    assert.deepEqual(trip.days.find(({ id }) => id === item.dayId).stops, trip.stops);
    assert.equal(trip.stops.length, trip.completedStopCount);
    assert.ok(trip.stops.every(stop => stop.visitStatus === "VISITED" && stop.routeId === trip.id && stop.dayId === item.dayId));
  }
  for (const list of [inbox, trips, mocks.LikedSharedRouteConnection.likedRouteConnection]) {
    assert.deepEqual(list.pageInfo, { hasNextPage: false, endCursor: null });
  }
});

test("Masil liked trips are visible to this account and have separate populated and empty checks", () => {
  const mocks = populatedReadMocks();
  const liked = mocks.LikedSharedRouteConnection.likedRouteConnection.nodes;
  assert.equal(liked[0].id, "storyboard-public");
  assert.ok(liked.length >= 2);
  for (const route of liked) {
    assert.ok(route.likedByMe && !route.isMine && route.visibility === "PUBLIC");
    assert.ok(!mocks.BlockedUsers.blockedUsers.some(({ id }) => id === route.owner.id));
    assert.equal(route.stops.length, route.totalStopCount);
  }
  const settings = mocks.NotificationSettings.notificationSettings;
  assert.ok(settings.festivalEnabled && settings.festivalRegionCodes.length && settings.routeReviewEnabled);
  assert.deepEqual(Object.keys(mocks).sort(), Object.keys(variantMarkers).sort());
  for (const { populated, empty } of Object.values(variantMarkers)) {
    assert.ok(populated.length && empty.length);
    assert.ok(populated.every(marker => !empty.includes(marker)));
  }
});

test("Masil separates a running trip and tomorrow's draft across the local year boundary", () => {
  const [current, next] = scheduledTrips(new Date(2026, 11, 31, 12));
  assert.equal(current.travelStartDate, "2026-12-31");
  assert.equal(next.travelStartDate, "2027-01-01");
  assert.equal(current.status, "ACTIVE");
  assert.equal(next.status, "DRAFT");
  assert.equal(next.startedAt, null);
  assert.equal(current.completedStopCount, 1);
  assert.equal(next.completedStopCount, 0);
  for (const trip of [current, next]) {
    assert.equal(trip.completedAt, null);
    assert.deepEqual(trip.stops, trip.days[0].stops);
    assert.equal(trip.stops.at(-1).visitStatus, "PENDING");
    assert.equal(trip.stops.at(-1).visitedAt, null);
  }
});
