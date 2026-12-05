import { produce } from "@ndn/endpoint";
import { Data } from "@ndn/packet";
import { toUtf8 } from "@ndn/util";
import { openUplinks } from "@ndn/cli-common";
await openUplinks();

const producers = produce("/videobola/match1", async (interest) => {
  console.log(`Interest masuk: ${interest.name}`);

  const data = new Data(interest.name, Data.FreshnessPeriod(5000));

  data.content = toUtf8("Liverpool Badut,Manchester United Juara");

  return data;
});
const producer = produce("/ndn/semut", async (interest) => {
  console.log(`Interest masuk: ${interest.name}`);

  const data = new Data(interest.name, Data.FreshnessPeriod(5000));

  data.content = toUtf8("123");

  return data;
});
