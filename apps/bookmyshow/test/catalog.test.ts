import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { backends } from "./support.ts";

const DAY = 24 * 3600_000;

// The catalog read model must behave identically in memory and on Postgres.
for (const backend of backends.filter((b) => b.name !== "redis")) {
  describe(`Catalog on ${backend.name}`, { skip: !backend.available }, () => {
    test("home page: movies with an upcoming show in the city, none elsewhere or once started", async () => {
      const env = await backend.make();
      try {
        const catalog = await env.catalog(env.clock.now() + DAY);
        assert.deepEqual(
          (await catalog.listMovies("bengaluru", env.clock.now())).map((m) => m.title),
          ["Interstellar"],
        );
        assert.deepEqual(await catalog.listMovies("mumbai", env.clock.now()), []);
        assert.deepEqual(
          await catalog.listMovies("bengaluru", env.clock.now() + 2 * DAY),
          [],
          "its only show has started",
        );
      } finally {
        await env.close();
      }
    });

    test("show details expose movie, theatre, and the full seat layout with categories", async () => {
      const env = await backend.make();
      try {
        const catalog = await env.catalog(env.clock.now() + DAY);
        const show = await catalog.getShow("shw_1");
        const [movie, theatre, screen] = await Promise.all([
          catalog.getMovie(show.movieId),
          catalog.getTheatre(show.theatreId),
          catalog.getScreen(show.screenId),
        ]);
        assert.equal(movie.durationMin, 169);
        assert.deepEqual(
          { name: theatre.name, city: theatre.city },
          { name: "PVR Orion", city: "bengaluru" },
        );
        assert.equal(screen.seats.length, 40);
        assert.deepEqual(
          screen.seats.find((s) => s.id === "A1"),
          { id: "A1", row: "A", number: 1, category: "RECLINER" },
        );
        assert.equal(show.priceByCategory.RECLINER, 90_000);
        await assert.rejects(catalog.getMovie("nope"), { code: "NOT_FOUND" });
        await assert.rejects(catalog.getTheatre("nope"), { code: "NOT_FOUND" });
      } finally {
        await env.close();
      }
    });
  });
}
