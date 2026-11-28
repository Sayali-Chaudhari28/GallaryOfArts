import type { Config } from "@netlify/functions";
import { releaseExpiredOrderReservations } from "../../lib/order-reservations";

export default async function releaseExpiredOrders(_request: Request) {
  const released = await releaseExpiredOrderReservations();
  console.info(`Released stock for ${released} expired unpaid order(s).`);
}

export const config: Config = {
  schedule: "*/5 * * * *",
};
