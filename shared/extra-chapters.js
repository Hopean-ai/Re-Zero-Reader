// Hand-curated chapters on hosts with no machine-readable index (Google Docs / Google Sites).
// Only links and titles live here; text is fetched from the translator's page at read time like any
// other chapter. Merged into the TOC by mergeSupplement (skipped if Witch Cult starts listing them).
// `after: N` places an unnumbered entry right after chapter N of its arc.
//
// Sources: Eminent Translations' WN index (Google Docs links, ch. 14-25 + interlude) and
// Moonblue Translations (https://sites.google.com/view/moonbluetranslations, ch. 26-53; its ch. 52 page
// links to remonwater.wordpress.com).

export const EXTRA_CHAPTERS = [
  // Arc 3 ch. 14-25 + interlude: Google Docs (via Eminent's index). Ch. 26-53: Moonblue Translations (52: remonwater).
  { id: 'gdoc--arc-3-chapter-14', arc: 3, title: 'Chapter 14: The Beginning of the Royal Selection', url: 'https://docs.google.com/document/d/e/2PACX-1vS1zEZxXX5VXKPgSpGFGpvyA1eK9C8PNX8UcIxIvmBmntde2wViWOqohLtw1IIY27KVgMDjF2J3SSb2/pub' },
  { id: 'gdoc--arc-3-chapter-15', arc: 3, title: 'Chapter 15: A Close Call', url: 'https://docs.google.com/document/d/e/2PACX-1vSfFfbELUg85dCcA3XGhk80uyxYpX7v30pXEzv6dpZ232utu_r6scWGCm4UdvZqm8x7gnD83xYXn5X3/pub' },
  { id: 'gdoc--arc-3-chapter-16', arc: 3, title: 'Chapter 16: Statements of Policy', url: 'https://docs.google.com/document/d/e/2PACX-1vSwRDXVe331tV25J4UM3WB3cjOmfsnxmQ6uguYMsJmgUueAwHnw6hTzNM3WfBnAh6Ak0REQli2qI69o/pub' },
  { id: 'gdoc--arc-3-chapter-17', arc: 3, title: 'Chapter 17: The Arrogant Speech', url: 'https://docs.google.com/document/d/e/2PACX-1vTBTpux0j8HBNTqNpKBVZ6N1jHVdwT4XPxaXMmT-4_ugmD3uwsDhaVEe0epmWexATgHVSymFu-LwCTn/pub' },
  { id: 'gdoc--arc-3-chapter-18', arc: 3, title: 'Chapter 18: The Greedy Merchant', url: 'https://docs.google.com/document/d/e/2PACX-1vTVFPpPrOwJ0pYt-Tyo-8G2TCQLrd5rq0TmKMg8ZMKmfxavKY2_tYdcyXbabMSQ1KjqvVMCoLbENM3g/pub' },
  { id: 'gdoc--arc-3-chapter-19', arc: 3, title: 'Chapter 19: The Silver-Haired Witch’s Wish', url: 'https://docs.google.com/document/d/e/2PACX-1vQh1vxjz09gh1IodvwqdleCrSgHFdm6G89GT2WRVtYOZbaDQaQSTuycfm882zZR_oxCnGxjGSVuJL3O/pub' },
  { id: 'gdoc--arc-3-chapter-20', arc: 3, title: 'Chapter 20: Self-Proclaimed Knight “Natsuki Subaru”', url: 'https://docs.google.com/document/d/e/2PACX-1vS0ibEqfT9PSmdBgqHrCM2G7Aw45cxi9QHk3YUsuoAClZiFZUfX_SWE8A2qM2UqQ7rQDTWMGRIu1C3n/pub' },
  { id: 'gdoc--arc-3-chapter-21', arc: 3, title: 'Chapter 21: The Cost of Shallow Thinking and the Old Man’s Will', url: 'https://docs.google.com/document/d/e/2PACX-1vRlpWCWbTYkVRqUk6apGBp9vlpe65lyF9_b3-WuUDIH82MKa1LuH4Tb4ESiyIPjZFyOd3pwul6ue-Z5/pub' },
  { id: 'gdoc--arc-3-chapter-22', arc: 3, title: 'Chapter 22: The Last Master and Servant', url: 'https://docs.google.com/document/d/e/2PACX-1vRJ-tvN7_CymVjGSYtoD0emrH8e6V-xZw0u9FcKh7N3thxFyysuEClA8iFKl6Zkvey8EuvSylB88aoX/pub' },
  { id: 'gdoc--arc-3-chapter-23', arc: 3, title: 'Chapter 23: The Self-Proclaimed Knight and the Knights', url: 'https://docs.google.com/document/d/e/2PACX-1vTuFBAG56r9ssd3WYAog2n72oM9VT0Y0clAW68raGssyM448zrOmxB7HOFL_ihKd9VeNvrBHDGYAnup/pub' },
  { id: 'gdoc--arc-3-chapter-24', arc: 3, title: 'Chapter 24: The End of the Duel', url: 'https://docs.google.com/document/d/e/2PACX-1vQwVRxVK9ruVg9fheqrwIvfXnPJgJQWDxJLICJvDOT9vDNnxOSFdrlSOVc7R8tZ7nJV1AbDZaqlZDCG/pub' },
  { id: 'gdoc--arc-3-chapter-25', arc: 3, title: 'Chapter 25: Alone', url: 'https://docs.google.com/document/d/e/2PACX-1vQEQyB9mNcvnJnxO4b59oqGCnfkGBmWyYCYOywfA7rcYryhzZ3n5V6GY-9ejp-2WPHZrQ6Ainv2iifJ/pub' },
  { id: 'gdoc--arc-3-interlude-the-knights-speculation', arc: 3, title: 'Interlude: The Knights’ Speculation', url: 'https://docs.google.com/document/d/e/2PACX-1vSN_m6xaJxzcPEs7JbnBeEupR-qkOgQadMZFJugMD535L5_MY7-1Gv5ysXAKyGarE5tgQXZfnGoPXWd/pub', after: 25 },
  { id: 'moonblue--arc-3-chapter-26', arc: 3, title: 'Chapter 26: The Corroding Spirit', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-26' },
  { id: 'moonblue--arc-3-chapter-27', arc: 3, title: 'Chapter 27: The Voice of the City', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-27' },
  { id: 'moonblue--arc-3-chapter-28', arc: 3, title: 'Chapter 28: Backward Aspirations', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-28' },
  { id: 'moonblue--arc-3-chapter-29', arc: 3, title: 'Chapter 29: A Situation in Motion', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-29' },
  { id: 'moonblue--arc-3-chapter-30', arc: 3, title: 'Chapter 30: Rem’s Will', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-30' },
  { id: 'moonblue--arc-3-chapter-31', arc: 3, title: 'Chapter 31: Negotiations, Business Meetings, and Disconnects', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-31' },
  { id: 'moonblue--arc-3-chapter-32', arc: 3, title: 'Chapter 32: The Disease of Despair', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-32' },
  { id: 'moonblue--arc-3-chapter-33', arc: 3, title: 'Chapter 33: White', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-33' },
  { id: 'moonblue--arc-3-chapter-34', arc: 3, title: 'Chapter 34: The Outside of Madness', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-34' },
  { id: 'moonblue--arc-3-chapter-35', arc: 3, title: 'Chapter 35: The Way Home', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-35' },
  { id: 'moonblue--arc-3-chapter-36', arc: 3, title: 'Chapter 36: The Roar of Blood', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-36' },
  { id: 'moonblue--arc-3-chapter-37', arc: 3, title: 'Chapter 37: Sloth', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-37' },
  { id: 'moonblue--arc-3-chapter-38', arc: 3, title: 'Chapter 38: Return to Reality', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-38' },
  { id: 'moonblue--arc-3-chapter-39', arc: 3, title: 'Chapter 39: Miracle', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-39' },
  { id: 'moonblue--arc-3-chapter-40', arc: 3, title: 'Chapter 40: The Other Side of Killing Intent', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-40' },
  { id: 'moonblue--arc-3-chapter-41', arc: 3, title: 'Chapter 41: Childish Negotiations', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-41' },
  { id: 'moonblue--arc-3-chapter-42', arc: 3, title: 'Chapter 42: The Night of Breakdown', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-42' },
  { id: 'moonblue--arc-3-chapter-43', arc: 3, title: 'Chapter 43: Greed of a Pig', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-43' },
  { id: 'moonblue--arc-3-chapter-44', arc: 3, title: 'Chapter 44: Departure from the Royal Capital and a Reunion', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-44' },
  { id: 'moonblue--arc-3-chapter-45', arc: 3, title: 'Chapter 45: Encounter', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-45' },
  { id: 'moonblue--arc-3-chapter-46', arc: 3, title: 'Chapter 46: The Jaw of the White Whale', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-46' },
  { id: 'moonblue--arc-3-chapter-47', arc: 3, title: 'Chapter 47: The Result of Disgraceful Behavior', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-47' },
  { id: 'moonblue--arc-3-chapter-48', arc: 3, title: 'Chapter 48: The Words That Cannot be Said', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-48' },
  { id: 'moonblue--arc-3-chapter-49', arc: 3, title: 'Chapter 49: The Beast of the End', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-49' },
  { id: 'moonblue--arc-3-chapter-50', arc: 3, title: 'Chapter 50: The Location of Sin', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-50' },
  { id: 'moonblue--arc-3-chapter-51', arc: 3, title: 'Chapter 51: Pleading', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-51' },
  { id: 'remonwater--arc-3-chapter-52', arc: 3, title: 'Chapter 52: From Zero', url: 'https://remonwater.wordpress.com/2016/11/02/arc-3-chapter-52-from-zero/' },
  { id: 'moonblue--arc-3-chapter-53', arc: 3, title: 'Chapter 53: The Dealt Cards', url: 'https://sites.google.com/view/moonbluetranslations/translations/rezero/arc-3/chapter-53' },
];
