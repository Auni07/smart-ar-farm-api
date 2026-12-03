const crypto = require("crypto");
const pool = require("../config/db");

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const ACTIVITY_TYPE = {
  HARVEST_HUNT: 1, // Farm Harvest Hunt
  PLANT_DETECTIVE: 2, // Plant Detective Challenge
  EXPLORER: 3, // Farm Explorer Challenge
};

const MIN_UNIQUE_PLANTS = 10; // Game 2 & 3: minimum unique plants
const MAX_PLANTS_PER_SUBMIT = 100;

// Quiz size per game (EVERY PLAYER gets their own quiz, built from the
// plants that player scanned)
//   Game 2: 10 "identify" questions (generated, see generateIdentifyQuestions)
//   Game 3: 10 questions picked at random from ar_quiz_questions
const QUIZ_QUESTIONS = {
  [ACTIVITY_TYPE.PLANT_DETECTIVE]: 10,
  [ACTIVITY_TYPE.EXPLORER]: 10,
};
const QUESTIONS_PER_PLANT = 3; // Game 3: questions per plant in the pool
const IDENTIFY_OPTIONS = 4; // Game 2: answers per question
const POINTS_PER_CORRECT_ANSWER = 10; // Game 2 & 3 quiz scoring
const MAX_COLLECT_PER_REQUEST = 20; // Game 1: anti-abuse cap per request

// Game 1 points per collected item
const RARITY_POINTS = { common: 1, uncommon: 2, rare: 3 };

// Passcode: 6 chars, no confusing characters (0/O, 1/I)
const SESSION_CODE_LENGTH = 6;
const SESSION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const isPositiveInt = (value) =>
  /^[1-9]\d*$/.test(String(value)) && Number(value) <= 2147483647;

const rollback = async (client) => {
  try {
    await client.query("ROLLBACK");
  } catch (e) {
    // ignore: no transaction in progress
  }
};

const generateCode = () =>
  Array.from(
    { length: SESSION_CODE_LENGTH },
    () => SESSION_CODE_ALPHABET[crypto.randomInt(SESSION_CODE_ALPHABET.length)]
  ).join("");

async function generateUniqueSessionCode(client) {
  for (let i = 0; i < 10; i++) {
    const code = generateCode();
    const exists = await client.query(
      "SELECT 1 FROM group_activity_sessions WHERE session_code = $1",
      [code]
    );
    if (exists.rowCount === 0) return code;
  }
  throw new Error("Unable to generate a unique session code");
}

function shuffle(array) {
  const a = [...array];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ------------------------------------------------------------------ */
/* Shared queries                                                      */
/* ------------------------------------------------------------------ */

const SESSION_SELECT = `
  SELECT
    s.id,
    s.activity_id,
    s.host_user_id,
    s.session_code,
    s.group_name,
    s.status,
    s.started_at,
    s.completed_at,
    s.created_at,
    a.name AS activity_name,
    a.type AS activity_type,
    a.description AS activity_description,
    h.username AS host_username
  FROM group_activity_sessions s
  JOIN group_activities a ON a.id = s.activity_id
  JOIN users h ON h.id = s.host_user_id
`;

// lock: "", "FOR SHARE OF s" or "FOR UPDATE OF s"
async function fetchSession(db, sessionId, lock = "") {
  const result = await db.query(`${SESSION_SELECT} WHERE s.id = $1 ${lock}`, [
    sessionId,
  ]);
  return result.rows[0] || null;
}

function formatSession(s) {
  return {
    id: s.id,
    session_code: s.session_code,
    group_name: s.group_name,
    status: s.status,
    activity: {
      id: s.activity_id,
      name: s.activity_name,
      type: s.activity_type,
      description: s.activity_description,
    },
    host: {
      user_id: s.host_user_id,
      username: s.host_username,
    },
    started_at: s.started_at,
    completed_at: s.completed_at,
    created_at: s.created_at,
  };
}

// lock: "" or "FOR UPDATE"
async function getParticipant(db, sessionId, userId, lock = "") {
  const result = await db.query(
    `
    SELECT *
    FROM group_activity_participants
    WHERE session_id = $1 AND user_id = $2
    ${lock}
    `,
    [sessionId, userId]
  );
  return result.rows[0] || null;
}

// Ranked participants (ties share the same rank)
async function getLeaderboard(db, sessionId) {
  const result = await db.query(
    `
    SELECT
      p.user_id,
      u.username,
      u.avatar,
      p.score,
      RANK() OVER (ORDER BY p.score DESC)::INT AS rank,
      (p.user_id = s.host_user_id) AS is_host,
      p.joined_at,
      p.completed_at,
      COALESCE(c.leaf, 0) AS leaf,
      COALESCE(c.flower, 0) AS flower,
      COALESCE(c.fruit, 0) AS fruit
    FROM group_activity_participants p
    JOIN group_activity_sessions s ON s.id = p.session_id
    JOIN users u ON u.id = p.user_id
    LEFT JOIN (
      SELECT
        gc.user_id,
        SUM(gc.collected_count) FILTER (WHERE pc.collection_type = 'leaf')::INT   AS leaf,
        SUM(gc.collected_count) FILTER (WHERE pc.collection_type = 'flower')::INT AS flower,
        SUM(gc.collected_count) FILTER (WHERE pc.collection_type = 'fruit')::INT  AS fruit
      FROM group_activity_collections gc
      JOIN plant_collections pc ON pc.id = gc.collection_id
      WHERE gc.session_id = $1
      GROUP BY gc.user_id
    ) c ON c.user_id = p.user_id
    WHERE p.session_id = $1
    ORDER BY p.score DESC, p.joined_at ASC, p.user_id ASC
    `,
    [sessionId]
  );

  return result.rows.map((row) => ({
    rank: row.rank,
    user_id: row.user_id,
    username: row.username,
    avatar: row.avatar,
    score: row.score,
    is_host: row.is_host,
    collected: {
      leaf: row.leaf,
      flower: row.flower,
      fruit: row.fruit,
    },
    joined_at: row.joined_at,
    completed_at: row.completed_at,
  }));
}

// Plants scanned by ONE player in this session
async function getSessionPlants(db, sessionId, userId) {
  const result = await db.query(
    `
    SELECT
      pl.id,
      pl.common_name,
      pl.image_urls,
      sp.scanned_by,
      sp.scanned_at
    FROM group_activity_session_plants sp
    JOIN plants pl ON pl.id = sp.plant_id
    WHERE sp.session_id = $1 AND sp.user_id = $2
    ORDER BY sp.scanned_at ASC, pl.id ASC
    `,
    [sessionId, userId]
  );
  return result.rows;
}

// Game 3 questions saved for ONE player. Correct answers are NOT exposed.
async function getSessionQuestions(db, sessionId, userId) {
  const result = await db.query(
    `
    SELECT
      sq.question_order,
      q.id AS question_id,
      q.plant_id,
      q.question_type,
      q.question_text,
      COALESCE(
        json_agg(
          json_build_object('id', o.id, 'option_text', o.option_text)
          ORDER BY o.id
        ) FILTER (WHERE o.id IS NOT NULL),
        '[]'
      ) AS options
    FROM group_activity_session_questions sq
    JOIN ar_quiz_questions q ON q.id = sq.question_id
    LEFT JOIN ar_quiz_question_options o ON o.question_id = q.id
    WHERE sq.session_id = $1 AND sq.user_id = $2
    GROUP BY sq.question_order, q.id
    ORDER BY sq.question_order ASC
    `,
    [sessionId, userId]
  );
  return result.rows;
}

const normalizeName = (name) => String(name || "").trim().toLowerCase();

// image key of a plant: the app loads assets/plants/plant_<id>.png
const plantImageKey = (plantId) => `plant_${plantId}`;

// Game 2 questions saved for ONE player. Correct answers are NOT exposed.
//   question_type 1: image -> name
//     { image: "plant_5", options: [{ id, option_text: "Aloe Vera" }, ...] }
//   question_type 2: name -> image
//     { plant_name: "Aloe Vera", options: [{ id, image: "plant_5" }, ...] }
async function getIdentifyQuestions(db, sessionId, userId) {
  const questionResult = await db.query(
    `
    SELECT
      q.id AS question_id,
      q.question_order,
      q.question_type,
      q.plant_id,
      p.common_name AS plant_name
    FROM group_activity_identify_questions q
    JOIN plants p ON p.id = q.plant_id
    WHERE q.session_id = $1 AND q.user_id = $2
    ORDER BY q.question_order ASC
    `,
    [sessionId, userId]
  );

  const optionResult = await db.query(
    `
    SELECT
      o.id,
      o.question_id,
      o.plant_id,
      p.common_name
    FROM group_activity_identify_options o
    JOIN plants p ON p.id = o.plant_id
    WHERE o.question_id IN (
      SELECT id FROM group_activity_identify_questions
      WHERE session_id = $1 AND user_id = $2
    )
    ORDER BY o.question_id ASC, o.option_order ASC
    `,
    [sessionId, userId]
  );

  const optionsByQuestion = new Map();
  optionResult.rows.forEach((o) => {
    if (!optionsByQuestion.has(o.question_id)) {
      optionsByQuestion.set(o.question_id, []);
    }
    optionsByQuestion.get(o.question_id).push(o);
  });

  return questionResult.rows.map((q) => {
    const options = optionsByQuestion.get(q.question_id) || [];

    if (q.question_type === 1) {
      return {
        question_order: q.question_order,
        question_id: q.question_id,
        question_type: 1,
        question_text: "What is the name of this plant?",
        image: plantImageKey(q.plant_id),
        options: options.map((o) => ({
          id: o.id,
          option_text: o.common_name,
        })),
      };
    }

    return {
      question_order: q.question_order,
      question_id: q.question_id,
      question_type: 2,
      question_text: `Which picture shows ${q.plant_name}?`,
      plant_name: q.plant_name,
      options: options.map((o) => ({
        id: o.id,
        image: plantImageKey(o.plant_id),
      })),
    };
  });
}

// Questions of ONE player in a session, in the format of its game
async function getQuestionsForSession(db, sessionId, userId, activityType) {
  if (activityType === ACTIVITY_TYPE.PLANT_DETECTIVE) {
    return getIdentifyQuestions(db, sessionId, userId);
  }
  if (activityType === ACTIVITY_TYPE.EXPLORER) {
    return getSessionQuestions(db, sessionId, userId);
  }
  return [];
}

// ------------------------------------------------------------------
// Question generation (called once PER PLAYER, when that player saves
// their own plant list)
// ------------------------------------------------------------------

// Game 2: 10 random scanned plants -> 10 questions. Each question is
// randomly type 1 (image -> name) or type 2 (name -> image) and has 4
// answers: the correct plant + 3 random plants (any plant 1..120).
async function generateIdentifyQuestions(
  client,
  sessionId,
  userId,
  scannedPlantIds
) {
  const total = QUIZ_QUESTIONS[ACTIVITY_TYPE.PLANT_DETECTIVE];

  const plantResult = await client.query(
    "SELECT id, common_name FROM plants ORDER BY id"
  );
  const allPlants = plantResult.rows;

  if (allPlants.length < IDENTIFY_OPTIONS) {
    return { error: "Not enough plants to create the answer options" };
  }

  const nameOf = new Map(allPlants.map((p) => [p.id, p.common_name]));
  const targets = shuffle(scannedPlantIds).slice(0, total);
  const warnings = [];

  if (targets.length < total) {
    warnings.push({
      message: `Only ${targets.length} of ${total} questions could be created`,
    });
  }

  for (let i = 0; i < targets.length; i++) {
    const plantId = targets[i];
    const correctName = normalizeName(nameOf.get(plantId));

    // 1 = image -> name, 2 = name -> image
    const questionType = crypto.randomInt(2) + 1;

    // 3 wrong plants: random, and never with the same name as the answer
    const wrongIds = [];
    const usedNames = new Set([correctName]);

    for (const candidate of shuffle(allPlants)) {
      if (candidate.id === plantId) continue;

      const name = normalizeName(candidate.common_name);
      if (usedNames.has(name)) continue;

      usedNames.add(name);
      wrongIds.push(candidate.id);

      if (wrongIds.length === IDENTIFY_OPTIONS - 1) break;
    }

    if (wrongIds.length < IDENTIFY_OPTIONS - 1) {
      return { error: "Not enough different plants to create the options" };
    }

    const optionPlantIds = shuffle([plantId, ...wrongIds]);

    const questionInsert = await client.query(
      `
      INSERT INTO group_activity_identify_questions (
        session_id,
        user_id,
        question_order,
        question_type,
        plant_id
      )
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id
      `,
      [sessionId, userId, i + 1, questionType, plantId]
    );

    await client.query(
      `
      INSERT INTO group_activity_identify_options (
        question_id,
        plant_id,
        option_order
      )
      SELECT $1::int, t.p, t.o
      FROM unnest($2::int[], $3::int[]) AS t(p, o)
      `,
      [
        questionInsert.rows[0].id,
        optionPlantIds,
        optionPlantIds.map((_, index) => index + 1),
      ]
    );
  }

  return { count: targets.length, warnings };
}

// Game 3: pool = 3 questions of every scanned plant (ar_quiz_questions),
// then 10 are picked at random.
async function generateExplorerQuestions(
  client,
  sessionId,
  userId,
  scannedPlantIds
) {
  const total = QUIZ_QUESTIONS[ACTIVITY_TYPE.EXPLORER];

  const poolResult = await client.query(
    `
    SELECT id, plant_id
    FROM (
      SELECT
        q.id,
        q.plant_id,
        ROW_NUMBER() OVER (PARTITION BY q.plant_id ORDER BY q.id) AS rn
      FROM ar_quiz_questions q
      WHERE q.plant_id = ANY($1::int[])
    ) t
    WHERE rn <= $2
    `,
    [scannedPlantIds, QUESTIONS_PER_PLANT]
  );

  if (poolResult.rowCount === 0) {
    return { error: "No quiz questions found for the selected plants" };
  }

  const warnings = [];

  const plantsWithQuestions = new Set(poolResult.rows.map((r) => r.plant_id));
  const missing = scannedPlantIds.filter((id) => !plantsWithQuestions.has(id));

  if (missing.length > 0) {
    warnings.push({
      message: "Some plants have no quiz questions",
      plant_ids: missing,
    });
  }

  const picked = shuffle(poolResult.rows).slice(0, total);

  if (picked.length < total) {
    warnings.push({
      message: `Only ${picked.length} of ${total} questions are available`,
    });
  }

  await client.query(
    `
    INSERT INTO group_activity_session_questions (
      session_id,
      user_id,
      question_id,
      question_order
    )
    SELECT $1::int, $4::int, t.q, t.o
    FROM unnest($2::int[], $3::int[]) AS t(q, o)
    `,
    [
      sessionId,
      picked.map((r) => r.id),
      picked.map((_, index) => index + 1),
      userId,
    ]
  );

  return { count: picked.length, warnings };
}

// Progress of ONE player (their own plant list / their own quiz)
async function getProgress(db, sessionId, userId) {
  const result = await db.query(
    `
    SELECT
      (SELECT COUNT(*)::INT FROM group_activity_session_plants
        WHERE session_id = $1 AND user_id = $2) AS plants_saved,
      (
        (SELECT COUNT(*) FROM group_activity_session_questions
          WHERE session_id = $1 AND user_id = $2)
        +
        (SELECT COUNT(*) FROM group_activity_identify_questions
          WHERE session_id = $1 AND user_id = $2)
      )::INT AS questions_saved
    `,
    [sessionId, userId]
  );
  return result.rows[0];
}

/* ------------------------------------------------------------------ */
/* 1. Create a group activity                                          */
/*    POST /create  { host_user_id, activity_type: 1|2|3 }             */
/* ------------------------------------------------------------------ */

exports.createGroupActivity = async (req, res) => {
  const client = await pool.connect();

  try {
    const { host_user_id, activity_type, group_name } = req.body;

    if (!isPositiveInt(host_user_id)) {
      return res.status(400).json({
        error: "Valid Host User ID is required",
      });
    }

    if (![1, 2, 3].includes(Number(activity_type))) {
      return res.status(400).json({
        error: "activity_type must be 1, 2 or 3",
      });
    }

    // optional group name (max 24 characters)
    let groupName = null;

    if (group_name !== undefined && group_name !== null) {
      if (typeof group_name !== "string") {
        return res.status(400).json({ error: "group_name must be text" });
      }

      groupName = group_name.trim();

      if (groupName.length > 24) {
        return res.status(400).json({
          error: "group_name must be 24 characters or fewer",
        });
      }

      if (groupName === "") groupName = null;
    }

    await client.query("BEGIN");

    // check host existence
    const userResult = await client.query(
      "SELECT id FROM users WHERE id = $1",
      [host_user_id]
    );

    if (userResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }

    // check activity existence
    const activityResult = await client.query(
      `
      SELECT id, is_active
      FROM group_activities
      WHERE type = $1
      `,
      [Number(activity_type)]
    );

    if (activityResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity type not found" });
    }

    if (!activityResult.rows[0].is_active) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "This group activity is currently unavailable",
      });
    }

    const sessionCode = await generateUniqueSessionCode(client);

    const sessionInsert = await client.query(
      `
      INSERT INTO group_activity_sessions (
        activity_id,
        host_user_id,
        session_code,
        group_name,
        status
      )
      VALUES ($1, $2, $3, $4, 'waiting')
      RETURNING id
      `,
      [activityResult.rows[0].id, host_user_id, sessionCode, groupName]
    );

    const sessionId = sessionInsert.rows[0].id;

    // host automatically becomes the first participant
    await client.query(
      `
      INSERT INTO group_activity_participants (session_id, user_id)
      VALUES ($1, $2)
      `,
      [sessionId, host_user_id]
    );

    await client.query("COMMIT");

    const session = await fetchSession(client, sessionId);
    const leaderboard = await getLeaderboard(client, sessionId);

    res.status(201).json({
      message: "Group activity created successfully",
      session: formatSession(session),
      participant_count: leaderboard.length,
      leaderboard,
    });
  } catch (err) {
    await rollback(client);

    console.error("Create group activity error:", err);

    res.status(500).json({
      error: "Unable to create group activity",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* 2. Join with passcode                                               */
/*    POST /join  { user_id, session_code }                            */
/* ------------------------------------------------------------------ */

exports.joinGroupActivity = async (req, res) => {
  const client = await pool.connect();

  try {
    const { user_id, session_code } = req.body;

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    const code =
      typeof session_code === "string" ? session_code.trim().toUpperCase() : "";

    if (!code || code.length > 20) {
      return res.status(400).json({ error: "Passcode is required" });
    }

    await client.query("BEGIN");

    // check user existence
    const userResult = await client.query(
      "SELECT id FROM users WHERE id = $1",
      [user_id]
    );

    if (userResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }

    // look for the passcode among all ACTIVE group activities
    const sessionResult = await client.query(
      `
      ${SESSION_SELECT}
      WHERE s.session_code = $1
        AND s.status IN ('waiting', 'ongoing')
      FOR SHARE OF s
      `,
      [code]
    );

    if (sessionResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "Incorrect passcode, or this group activity is no longer active",
      });
    }

    const session = sessionResult.rows[0];

    const existing = await getParticipant(client, session.id, user_id);

    // players can join while the activity is waiting OR already ongoing
    // (the passcode lookup above only finds waiting / ongoing sessions)

    let isNewJoin = false;

    if (!existing) {
      await client.query(
        `
        INSERT INTO group_activity_participants (session_id, user_id)
        VALUES ($1, $2)
        ON CONFLICT (session_id, user_id) DO NOTHING
        `,
        [session.id, user_id]
      );
      isNewJoin = true;
    }

    await client.query("COMMIT");

    const leaderboard = await getLeaderboard(client, session.id);

    res.status(isNewJoin ? 201 : 200).json({
      message: isNewJoin
        ? "Joined group activity successfully"
        : "You are already in this group activity",
      is_new_join: isNewJoin,
      is_host: session.host_user_id === Number(user_id),
      session: formatSession(session),
      participant_count: leaderboard.length,
      leaderboard,
    });
  } catch (err) {
    await rollback(client);

    console.error("Join group activity error:", err);

    res.status(500).json({
      error: "Unable to join group activity",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* 3. Live info + leaderboard                                          */
/*    GET /:sessionId/live?user_id=                                    */
/* ------------------------------------------------------------------ */

exports.getLiveSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { user_id } = req.query;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    const session = await fetchSession(pool, sessionId);

    if (!session) {
      return res.status(404).json({ error: "Group activity not found" });
    }

    const participant = await getParticipant(pool, sessionId, user_id);

    if (!participant) {
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    const [leaderboard, progress] = await Promise.all([
      getLeaderboard(pool, sessionId),
      getProgress(pool, sessionId, user_id),
    ]);

    const me = leaderboard.find((p) => p.user_id === Number(user_id)) || null;

    res.json({
      session: formatSession(session),
      participant_count: leaderboard.length,
      me: me ? { rank: me.rank, score: me.score } : null,
      leaderboard,
      progress, // plants_saved / questions_saved of THIS player (Game 2 & 3)
    });
  } catch (err) {
    console.error("Get live group activity error:", err);

    res.status(500).json({
      error: "Unable to retrieve group activity",
    });
  }
};

/* ------------------------------------------------------------------ */
/* 4. Game 1: update collection during the game                        */
/*    POST /:sessionId/collect                                         */
/*    { user_id, collection_id, quantity? }                            */
/*    collection_id = plant_collections.id                             */
/* ------------------------------------------------------------------ */

exports.updateCollection = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id, collection_id, plant_id } = req.body;
    const quantity =
      req.body.quantity === undefined ? 1 : Number(req.body.quantity);

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    // the app can send either the plant_collections id or just the plant id
    const byCollectionId = isPositiveInt(collection_id);

    if (!byCollectionId && !isPositiveInt(plant_id)) {
      return res.status(400).json({
        error: "Valid Collection ID or Plant ID is required",
      });
    }

    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_COLLECT_PER_REQUEST
    ) {
      return res.status(400).json({
        error: `quantity must be between 1 and ${MAX_COLLECT_PER_REQUEST}`,
      });
    }

    await client.query("BEGIN");

    // FOR SHARE: collects don't block each other, but "finish" will wait
    const session = await fetchSession(client, sessionId, "FOR SHARE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    if (Number(session.activity_type) !== ACTIVITY_TYPE.HARVEST_HUNT) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Collecting is only available in Farm Harvest Hunt",
      });
    }

    if (session.status !== "ongoing") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This group activity is not ongoing",
      });
    }

    const participant = await getParticipant(client, sessionId, user_id);

    if (!participant) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    // what was collected (leaf / flower / fruit + rarity)
    const collectionResult = await client.query(
      `
      SELECT id, plant_id, collection_type, rarity
      FROM plant_collections
      WHERE ${byCollectionId ? "id" : "plant_id"} = $1
      `,
      [byCollectionId ? collection_id : plant_id]
    );

    if (collectionResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Collection item not found" });
    }

    const item = collectionResult.rows[0];
    const pointsEarned = (RARITY_POINTS[item.rarity] || 1) * quantity;

    // every plant can only be collected once per player in a group activity
    const alreadyCollected = await client.query(
      `
      SELECT 1
      FROM group_activity_collections
      WHERE session_id = $1 AND user_id = $2 AND collection_id = $3
      `,
      [sessionId, user_id, item.id]
    );

    if (alreadyCollected.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "You have already collected this plant in this group activity",
      });
    }

    // upsert the per-session collection count
    await client.query(
      `
      INSERT INTO group_activity_collections (
        session_id,
        user_id,
        collection_id,
        collected_count,
        first_collected_at,
        last_collected_at
      )
      VALUES ($1, $2, $3, $4, NOW(), NOW())
      ON CONFLICT (session_id, user_id, collection_id)
      DO UPDATE SET
        collected_count = group_activity_collections.collected_count
                          + EXCLUDED.collected_count,
        last_collected_at = NOW()
      `,
      [sessionId, user_id, item.id, quantity]
    );

    // add points to the participant
    const scoreResult = await client.query(
      `
      UPDATE group_activity_participants
      SET score = score + $3
      WHERE session_id = $1 AND user_id = $2
      RETURNING score
      `,
      [sessionId, user_id, pointsEarned]
    );

    const score = scoreResult.rows[0].score;

    // current rank (ties share the same rank)
    const rankResult = await client.query(
      `
      SELECT 1 + COUNT(*)::INT AS rank
      FROM group_activity_participants
      WHERE session_id = $1 AND score > $2
      `,
      [sessionId, score]
    );

    // totals per collection type for this user in this session
    const totalsResult = await client.query(
      `
      SELECT pc.collection_type, SUM(gc.collected_count)::INT AS total
      FROM group_activity_collections gc
      JOIN plant_collections pc ON pc.id = gc.collection_id
      WHERE gc.session_id = $1 AND gc.user_id = $2
      GROUP BY pc.collection_type
      `,
      [sessionId, user_id]
    );

    await client.query("COMMIT");

    const totals = { leaf: 0, flower: 0, fruit: 0 };
    totalsResult.rows.forEach((row) => {
      totals[row.collection_type] = row.total;
    });

    res.json({
      message: "Collection updated",
      collected: {
        collection_id: item.id,
        plant_id: item.plant_id,
        collection_type: item.collection_type,
        rarity: item.rarity,
        quantity,
        points_earned: pointsEarned,
      },
      score,
      rank: rankResult.rows[0].rank,
      totals,
    });
  } catch (err) {
    await rollback(client);

    console.error("Update collection error:", err);

    res.status(500).json({
      error: "Unable to update collection",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* 5. Game 2 & 3: save scanned plant list                              */
/*    POST /:sessionId/plants  { user_id, plant_ids: [..] }            */
/*    - needs at least 10 unique plants                                */
/*    - every player saves their OWN list and gets their OWN quiz      */
/*    - Game 2: 10 generated "identify" questions (image->name or      */
/*              name->image, 4 answers each)                           */
/*    - Game 3: 10 random questions from ar_quiz_questions             */
/*              (pool = 3 questions per scanned plant)                 */
/* ------------------------------------------------------------------ */

exports.savePlantsAndGenerateQuestions = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id, plant_ids } = req.body;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    if (!Array.isArray(plant_ids) || !plant_ids.every(isPositiveInt)) {
      return res.status(400).json({
        error: "plant_ids must be an array of valid plant IDs",
      });
    }

    const uniquePlantIds = [...new Set(plant_ids.map(Number))];

    if (uniquePlantIds.length < MIN_UNIQUE_PLANTS) {
      return res.status(400).json({
        error: `At least ${MIN_UNIQUE_PLANTS} unique plants are required (received ${uniquePlantIds.length})`,
      });
    }

    if (uniquePlantIds.length > MAX_PLANTS_PER_SUBMIT) {
      return res.status(400).json({
        error: `A maximum of ${MAX_PLANTS_PER_SUBMIT} plants can be submitted`,
      });
    }

    await client.query("BEGIN");

    // FOR SHARE: players save their lists at the same time, "finish" waits
    const session = await fetchSession(client, sessionId, "FOR SHARE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    const activityType = Number(session.activity_type);

    if (
      activityType !== ACTIVITY_TYPE.PLANT_DETECTIVE &&
      activityType !== ACTIVITY_TYPE.EXPLORER
    ) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "This group activity does not use a scanned plant list",
      });
    }

    if (session.status !== "ongoing") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This group activity is not ongoing",
      });
    }

    // lock this player's row so THEIR list can only be submitted once
    // (other players are not blocked)
    const participant = await getParticipant(
      client,
      sessionId,
      user_id,
      "FOR UPDATE"
    );

    if (!participant) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    // did THIS player already submit their list?
    const alreadySaved = await client.query(
      `
      SELECT 1
      FROM group_activity_session_plants
      WHERE session_id = $1 AND user_id = $2
      LIMIT 1
      `,
      [sessionId, user_id]
    );

    if (alreadySaved.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "The plant list for this group activity has already been saved",
      });
    }

    // all plants must exist
    const plantCheck = await client.query(
      "SELECT id FROM plants WHERE id = ANY($1::int[])",
      [uniquePlantIds]
    );

    if (plantCheck.rowCount !== uniquePlantIds.length) {
      const found = new Set(plantCheck.rows.map((r) => r.id));
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Some plant IDs do not exist",
        invalid_plant_ids: uniquePlantIds.filter((id) => !found.has(id)),
      });
    }

    // save the plant list
    await client.query(
      `
      INSERT INTO group_activity_session_plants (
        session_id,
        user_id,
        plant_id,
        scanned_by
      )
      SELECT $1::int, $3::int, unnest($2::int[]), $3::int
      `,
      [sessionId, uniquePlantIds, user_id]
    );

    // Game 2 & 3: generate and save the quiz questions of THIS player
    const playerId = Number(user_id);

    const generated =
      activityType === ACTIVITY_TYPE.PLANT_DETECTIVE
        ? await generateIdentifyQuestions(
            client,
            sessionId,
            playerId,
            uniquePlantIds
          )
        : await generateExplorerQuestions(
            client,
            sessionId,
            playerId,
            uniquePlantIds
          );

    if (generated.error) {
      await client.query("ROLLBACK");
      return res.status(422).json({ error: generated.error });
    }

    const warnings = generated.warnings || [];

    await client.query("COMMIT");

    const plants = await getSessionPlants(client, sessionId, playerId);
    const questions = await getQuestionsForSession(
      client,
      sessionId,
      playerId,
      activityType
    );

    res.status(201).json({
      message: "Plant list and quiz questions saved successfully",
      plant_count: plants.length,
      plants,
      question_count: questions.length,
      questions,
      warnings,
    });
  } catch (err) {
    await rollback(client);

    console.error("Save plants / generate questions error:", err);

    res.status(500).json({
      error: "Unable to save plant list",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* 6. All group activities a user has joined                           */
/*    GET /user/:userId?status=&limit=&offset=                         */
/* ------------------------------------------------------------------ */

exports.getUserGroupActivities = async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.query;

    if (!isPositiveInt(userId)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    const allowedStatus = ["waiting", "ongoing", "completed", "cancelled"];

    if (status !== undefined && !allowedStatus.includes(status)) {
      return res.status(400).json({
        error: `status must be one of: ${allowedStatus.join(", ")}`,
      });
    }

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100
    );
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const userResult = await pool.query(
      "SELECT id FROM users WHERE id = $1",
      [userId]
    );

    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const result = await pool.query(
      `
      SELECT
        s.id,
        s.session_code,
        s.status,
        s.started_at,
        s.completed_at,
        s.created_at,
        a.id   AS activity_id,
        a.name AS activity_name,
        a.type AS activity_type,
        s.host_user_id,
        h.username AS host_username,
        p.score AS my_score,
        p.final_rank AS my_final_rank,
        (
          SELECT COUNT(*)::INT
          FROM group_activity_participants x
          WHERE x.session_id = s.id
        ) AS participant_count,
        (
          SELECT 1 + COUNT(*)::INT
          FROM group_activity_participants x
          WHERE x.session_id = s.id AND x.score > p.score
        ) AS my_rank,
        COUNT(*) OVER()::INT AS total_count
      FROM group_activity_participants p
      JOIN group_activity_sessions s ON s.id = p.session_id
      JOIN group_activities a ON a.id = s.activity_id
      JOIN users h ON h.id = s.host_user_id
      WHERE p.user_id = $1
        AND ($2::text IS NULL OR s.status = $2::text)
      ORDER BY s.created_at DESC
      LIMIT $3 OFFSET $4
      `,
      [userId, status || null, limit, offset]
    );

    res.json({
      total: result.rows.length > 0 ? result.rows[0].total_count : 0,
      limit,
      offset,
      group_activities: result.rows.map((row) => ({
        id: row.id,
        session_code: row.session_code,
        status: row.status,
        activity: {
          id: row.activity_id,
          name: row.activity_name,
          type: row.activity_type,
        },
        host: {
          user_id: row.host_user_id,
          username: row.host_username,
        },
        is_host: row.host_user_id === Number(userId),
        participant_count: row.participant_count,
        my_score: row.my_score,
        my_rank: row.my_rank,
        my_final_rank: row.my_final_rank,
        started_at: row.started_at,
        completed_at: row.completed_at,
        created_at: row.created_at,
      })),
    });
  } catch (err) {
    console.error("Get user group activities error:", err);

    res.status(500).json({
      error: "Unable to retrieve group activities",
    });
  }
};

/* ------------------------------------------------------------------ */
/* 7. One group activity in full (with leaderboard)                    */
/*    GET /:sessionId?user_id=                                         */
/* ------------------------------------------------------------------ */

exports.getGroupActivityDetail = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { user_id } = req.query;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    const session = await fetchSession(pool, sessionId);

    if (!session) {
      return res.status(404).json({ error: "Group activity not found" });
    }

    const participant = await getParticipant(pool, sessionId, user_id);

    if (!participant) {
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    const usesPlantList =
      Number(session.activity_type) !== ACTIVITY_TYPE.HARVEST_HUNT;

    const [leaderboard, plants, questions] = await Promise.all([
      getLeaderboard(pool, sessionId),
      usesPlantList ? getSessionPlants(pool, sessionId, user_id) : [],
      usesPlantList
        ? getQuestionsForSession(
            pool,
            sessionId,
            user_id,
            Number(session.activity_type)
          )
        : [],
    ]);

    const me = leaderboard.find((p) => p.user_id === Number(user_id)) || null;

    // Game 2 & 3: how many quiz questions there are / this player answered
    let quiz = null;

    if (usesPlantList) {
      const answeredResult = await pool.query(
        `
        SELECT COUNT(*)::INT AS answered
        FROM group_activity_quiz_answers
        WHERE session_id = $1 AND user_id = $2
        `,
        [sessionId, user_id]
      );

      quiz = {
        total_questions: questions.length,
        answered_count: answeredResult.rows[0].answered,
      };
    }

    res.json({
      session: formatSession(session),
      is_host: session.host_user_id === Number(user_id),
      participant_count: leaderboard.length,
      me: me
        ? { rank: me.rank, score: me.score, final_rank: participant.final_rank }
        : null,
      leaderboard,
      plants,
      questions,
      quiz,
    });
  } catch (err) {
    console.error("Get group activity detail error:", err);

    res.status(500).json({
      error: "Unable to retrieve group activity",
    });
  }
};

/* ------------------------------------------------------------------ */
/* Extra: host starts the game                                         */
/*    POST /:sessionId/start  { user_id }                              */
/* ------------------------------------------------------------------ */

exports.startGroupActivity = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id } = req.body;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    await client.query("BEGIN");

    const session = await fetchSession(client, sessionId, "FOR UPDATE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    if (session.host_user_id !== Number(user_id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "Only the host can start this group activity",
      });
    }

    if (session.status !== "waiting") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This group activity has already started or ended",
      });
    }

    await client.query(
      `
      UPDATE group_activity_sessions
      SET status = 'ongoing', started_at = NOW()
      WHERE id = $1
      `,
      [sessionId]
    );

    await client.query("COMMIT");

    const updated = await fetchSession(client, sessionId);

    res.json({
      message: "Group activity started",
      session: formatSession(updated),
    });
  } catch (err) {
    await rollback(client);

    console.error("Start group activity error:", err);

    res.status(500).json({
      error: "Unable to start group activity",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* Extra: host finishes the game and final ranks are saved             */
/*    POST /:sessionId/finish  { user_id }                             */
/* ------------------------------------------------------------------ */

exports.finishGroupActivity = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id } = req.body;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    await client.query("BEGIN");

    const session = await fetchSession(client, sessionId, "FOR UPDATE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    if (session.host_user_id !== Number(user_id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "Only the host can finish this group activity",
      });
    }

    if (session.status !== "ongoing") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "Only an ongoing group activity can be finished",
      });
    }

    await client.query(
      `
      UPDATE group_activity_sessions
      SET status = 'completed', completed_at = NOW()
      WHERE id = $1
      `,
      [sessionId]
    );

    // save final ranks (ties share the same rank)
    await client.query(
      `
      UPDATE group_activity_participants p
      SET final_rank = r.rank,
          completed_at = NOW()
      FROM (
        SELECT user_id, RANK() OVER (ORDER BY score DESC)::INT AS rank
        FROM group_activity_participants
        WHERE session_id = $1
      ) r
      WHERE p.session_id = $1 AND p.user_id = r.user_id
      `,
      [sessionId]
    );

    await client.query("COMMIT");

    const updated = await fetchSession(client, sessionId);
    const leaderboard = await getLeaderboard(client, sessionId);

    res.json({
      message: "Group activity completed",
      session: formatSession(updated),
      participant_count: leaderboard.length,
      leaderboard,
    });
  } catch (err) {
    await rollback(client);

    console.error("Finish group activity error:", err);

    res.status(500).json({
      error: "Unable to finish group activity",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* Extra: a participant leaves the group activity                      */
/*    POST /:sessionId/leave  { user_id }                              */
/*    The host cannot leave; the host must "finish" the activity.      */
/* ------------------------------------------------------------------ */

exports.leaveGroupActivity = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id } = req.body;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    await client.query("BEGIN");

    const session = await fetchSession(client, sessionId, "FOR UPDATE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    if (session.host_user_id === Number(user_id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "The host can't leave. End the activity instead.",
      });
    }

    if (session.status !== "waiting" && session.status !== "ongoing") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This group activity has already ended",
      });
    }

    const participant = await getParticipant(client, sessionId, user_id);

    if (!participant) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "You are not a participant of this group activity",
      });
    }

    // remove the player's in-game progress, then the player
    await client.query(
      `
      DELETE FROM group_activity_collections
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    await client.query(
      `
      DELETE FROM group_activity_quiz_answers
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    // the player's own plant list and personal quiz
    await client.query(
      `
      DELETE FROM group_activity_session_questions
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    // (its answer options are removed by ON DELETE CASCADE)
    await client.query(
      `
      DELETE FROM group_activity_identify_questions
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    await client.query(
      `
      DELETE FROM group_activity_session_plants
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    await client.query(
      `
      DELETE FROM group_activity_participants
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    await client.query("COMMIT");

    res.json({ message: "You left the group activity" });
  } catch (err) {
    await rollback(client);

    console.error("Leave group activity error:", err);

    res.status(500).json({
      error: "Unable to leave group activity",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* Quiz (Game 2 & 3)                                                   */
/* ------------------------------------------------------------------ */

// Number of quiz questions of ONE player
async function countQuizQuestions(db, sessionId, userId, activityType) {
  const table =
    activityType === ACTIVITY_TYPE.PLANT_DETECTIVE
      ? "group_activity_identify_questions"
      : "group_activity_session_questions";

  const result = await db.query(
    `SELECT COUNT(*)::INT AS total FROM ${table}
     WHERE session_id = $1 AND user_id = $2`,
    [sessionId, userId]
  );
  return result.rows[0].total;
}

// The correct answer + explanation of every question of the session.
// Sent together with the quiz, so the app can show the result of a tap
// immediately (the server still checks every answer it receives).
async function getQuizAnswerKey(db, sessionId, userId, activityType) {
  const key = new Map();

  if (activityType === ACTIVITY_TYPE.PLANT_DETECTIVE) {
    const result = await db.query(
      `
      SELECT
        q.id AS question_id,
        co.id AS correct_option_id,
        p.common_name
      FROM group_activity_identify_questions q
      JOIN group_activity_identify_options co
        ON co.question_id = q.id AND co.plant_id = q.plant_id
      JOIN plants p ON p.id = q.plant_id
      WHERE q.session_id = $1 AND q.user_id = $2
      `,
      [sessionId, userId]
    );

    result.rows.forEach((row) => {
      key.set(row.question_id, {
        correct_option_id: row.correct_option_id,
        explanation: `This is ${row.common_name}.`,
      });
    });
  } else {
    const result = await db.query(
      `
      SELECT DISTINCT ON (q.id)
        q.id AS question_id,
        co.id AS correct_option_id,
        q.explanation
      FROM group_activity_session_questions sq
      JOIN ar_quiz_questions q ON q.id = sq.question_id
      JOIN ar_quiz_question_options co
        ON co.question_id = q.id AND co.is_correct = TRUE
      WHERE sq.session_id = $1 AND sq.user_id = $2
      ORDER BY q.id, co.id
      `,
      [sessionId, userId]
    );

    result.rows.forEach((row) => {
      key.set(row.question_id, {
        correct_option_id: row.correct_option_id,
        explanation: row.explanation,
      });
    });
  }

  return key;
}

/* ------------------------------------------------------------------ */
/* GET /:sessionId/quiz?user_id=                                       */
/* The quiz questions (no correct answers) + what this player already  */
/* answered, so the quiz can be resumed or reviewed.                   */
/* ------------------------------------------------------------------ */

exports.getGroupQuiz = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { user_id } = req.query;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    const session = await fetchSession(pool, sessionId);

    if (!session) {
      return res.status(404).json({ error: "Group activity not found" });
    }

    const activityType = Number(session.activity_type);

    if (
      activityType !== ACTIVITY_TYPE.PLANT_DETECTIVE &&
      activityType !== ACTIVITY_TYPE.EXPLORER
    ) {
      return res.status(400).json({
        error: "This group activity has no quiz",
      });
    }

    const participant = await getParticipant(pool, sessionId, user_id);

    if (!participant) {
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    // the questions of THIS player
    const questions = await getQuestionsForSession(
      pool,
      sessionId,
      user_id,
      activityType
    );

    if (questions.length === 0) {
      return res.status(404).json({
        error:
          "The quiz is not ready yet. Scan your plants and press Done first.",
      });
    }

    // correct answer + explanation of every question (instant feedback)
    const answerKey = await getQuizAnswerKey(
      pool,
      sessionId,
      user_id,
      activityType
    );

    const questionsWithAnswers = questions.map((q) => {
      const known = answerKey.get(q.question_id);
      return {
        ...q,
        correct_option_id: known ? known.correct_option_id : null,
        explanation: known ? known.explanation : null,
      };
    });

    // what this player already answered (+ the correct answer of those)
    const answerResult =
      activityType === ACTIVITY_TYPE.PLANT_DETECTIVE
        ? await pool.query(
            `
            SELECT
              a.question_id,
              a.selected_option_id,
              a.is_correct,
              co.id AS correct_option_id,
              p.common_name
            FROM group_activity_quiz_answers a
            JOIN group_activity_identify_questions q
              ON q.id = a.question_id
             AND q.session_id = a.session_id
             AND q.user_id = a.user_id
            JOIN group_activity_identify_options co
              ON co.question_id = q.id AND co.plant_id = q.plant_id
            JOIN plants p ON p.id = q.plant_id
            WHERE a.session_id = $1 AND a.user_id = $2
            `,
            [sessionId, user_id]
          )
        : await pool.query(
            `
            SELECT DISTINCT ON (a.question_id)
              a.question_id,
              a.selected_option_id,
              a.is_correct,
              co.id AS correct_option_id,
              q.explanation
            FROM group_activity_quiz_answers a
            JOIN ar_quiz_questions q ON q.id = a.question_id
            JOIN ar_quiz_question_options co
              ON co.question_id = q.id AND co.is_correct = TRUE
            WHERE a.session_id = $1 AND a.user_id = $2
            ORDER BY a.question_id, co.id
            `,
            [sessionId, user_id]
          );

    const answers = answerResult.rows.map((row) => ({
      question_id: row.question_id,
      selected_option_id: row.selected_option_id,
      correct_option_id: row.correct_option_id,
      is_correct: row.is_correct,
      explanation:
        activityType === ACTIVITY_TYPE.PLANT_DETECTIVE
          ? `This is ${row.common_name}.`
          : row.explanation,
    }));

    res.json({
      session: formatSession(session),
      total_questions: questions.length,
      answered_count: answers.length,
      score: participant.score,
      points_per_correct: POINTS_PER_CORRECT_ANSWER,
      questions: questionsWithAnswers,
      answers,
    });
  } catch (err) {
    console.error("Get group quiz error:", err);

    res.status(500).json({
      error: "Unable to retrieve the quiz",
    });
  }
};

/* ------------------------------------------------------------------ */
/* POST /:sessionId/answer                                             */
/*    { user_id, question_id, selected_option_id }                     */
/* The server checks the answer, saves it and adds the points.         */
/* ------------------------------------------------------------------ */

exports.submitQuizAnswer = async (req, res) => {
  const client = await pool.connect();

  try {
    const { sessionId } = req.params;
    const { user_id, question_id, selected_option_id } = req.body;

    if (!isPositiveInt(sessionId)) {
      return res.status(400).json({ error: "Valid Session ID is required" });
    }

    if (!isPositiveInt(user_id)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    if (!isPositiveInt(question_id)) {
      return res.status(400).json({ error: "Valid Question ID is required" });
    }

    if (!isPositiveInt(selected_option_id)) {
      return res.status(400).json({ error: "Valid Option ID is required" });
    }

    const questionId = Number(question_id);
    const selectedOptionId = Number(selected_option_id);

    await client.query("BEGIN");

    // FOR SHARE: players answer at the same time, "finish" waits for them
    const session = await fetchSession(client, sessionId, "FOR SHARE OF s");

    if (!session) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Group activity not found" });
    }

    const activityType = Number(session.activity_type);

    if (
      activityType !== ACTIVITY_TYPE.PLANT_DETECTIVE &&
      activityType !== ACTIVITY_TYPE.EXPLORER
    ) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "This group activity has no quiz",
      });
    }

    if (session.status !== "ongoing") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "This group activity is not ongoing",
      });
    }

    const participant = await getParticipant(client, sessionId, user_id);

    if (!participant) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "You are not a participant of this group activity",
      });
    }

    const alreadyAnswered = await client.query(
      `
      SELECT 1
      FROM group_activity_quiz_answers
      WHERE session_id = $1 AND user_id = $2 AND question_id = $3
      `,
      [sessionId, user_id, questionId]
    );

    if (alreadyAnswered.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "You have already answered this question",
      });
    }

    let correctOptionId = null;
    let explanation = null;

    if (activityType === ACTIVITY_TYPE.PLANT_DETECTIVE) {
      // Game 2: the correct option is the one showing the question's plant
      const questionResult = await client.query(
        `
        SELECT q.id, q.plant_id, p.common_name
        FROM group_activity_identify_questions q
        JOIN plants p ON p.id = q.plant_id
        WHERE q.id = $1 AND q.session_id = $2 AND q.user_id = $3
        `,
        [questionId, sessionId, user_id]
      );

      if (questionResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: "Question not found in this group activity",
        });
      }

      const question = questionResult.rows[0];

      const optionResult = await client.query(
        `
        SELECT id, plant_id
        FROM group_activity_identify_options
        WHERE question_id = $1
        `,
        [questionId]
      );

      const options = optionResult.rows;

      if (!options.some((o) => o.id === selectedOptionId)) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "This option does not belong to the question",
        });
      }

      const correct = options.find((o) => o.plant_id === question.plant_id);
      correctOptionId = correct ? correct.id : null;
      explanation = `This is ${question.common_name}.`;
    } else {
      // Game 3: the question must be one of THIS player's questions
      const questionResult = await client.query(
        `
        SELECT q.id, q.explanation
        FROM group_activity_session_questions sq
        JOIN ar_quiz_questions q ON q.id = sq.question_id
        WHERE sq.session_id = $1 AND sq.user_id = $3 AND q.id = $2
        `,
        [sessionId, questionId, user_id]
      );

      if (questionResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: "Question not found in this group activity",
        });
      }

      const optionResult = await client.query(
        `
        SELECT id, is_correct
        FROM ar_quiz_question_options
        WHERE question_id = $1
        ORDER BY id
        `,
        [questionId]
      );

      const options = optionResult.rows;

      if (!options.some((o) => o.id === selectedOptionId)) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "This option does not belong to the question",
        });
      }

      const correct = options.find((o) => o.is_correct === true);
      correctOptionId = correct ? correct.id : null;
      explanation = questionResult.rows[0].explanation;
    }

    const isCorrect = correctOptionId === selectedOptionId;
    const pointsEarned = isCorrect ? POINTS_PER_CORRECT_ANSWER : 0;

    await client.query(
      `
      INSERT INTO group_activity_quiz_answers (
        session_id,
        user_id,
        question_id,
        selected_option_id,
        is_correct,
        points
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      `,
      [sessionId, user_id, questionId, selectedOptionId, isCorrect, pointsEarned]
    );

    const scoreResult = await client.query(
      `
      UPDATE group_activity_participants
      SET score = score + $3
      WHERE session_id = $1 AND user_id = $2
      RETURNING score
      `,
      [sessionId, user_id, pointsEarned]
    );

    const score = scoreResult.rows[0].score;

    const totalQuestions = await countQuizQuestions(
      client,
      sessionId,
      user_id,
      activityType
    );

    const answeredResult = await client.query(
      `
      SELECT COUNT(*)::INT AS answered
      FROM group_activity_quiz_answers
      WHERE session_id = $1 AND user_id = $2
      `,
      [sessionId, user_id]
    );

    const answeredCount = answeredResult.rows[0].answered;
    const finished = answeredCount >= totalQuestions;

    if (finished) {
      await client.query(
        `
        UPDATE group_activity_participants
        SET completed_at = NOW()
        WHERE session_id = $1 AND user_id = $2
        `,
        [sessionId, user_id]
      );
    }

    const rankResult = await client.query(
      `
      SELECT 1 + COUNT(*)::INT AS rank
      FROM group_activity_participants
      WHERE session_id = $1 AND score > $2
      `,
      [sessionId, score]
    );

    await client.query("COMMIT");

    res.json({
      is_correct: isCorrect,
      correct_option_id: correctOptionId,
      explanation,
      points_earned: pointsEarned,
      score,
      rank: rankResult.rows[0].rank,
      answered_count: answeredCount,
      total_questions: totalQuestions,
      finished,
    });
  } catch (err) {
    await rollback(client);

    // the same question answered twice at the same moment
    if (err && err.code === "23505") {
      return res.status(409).json({
        error: "You have already answered this question",
      });
    }

    console.error("Submit quiz answer error:", err);

    res.status(500).json({
      error: "Unable to save your answer",
    });
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* GET /user/:userId/active                                            */
/* Is this user in a group activity that is waiting or ongoing?        */
/* (used by the home screen; the app updates its preferences from it)  */
/* ------------------------------------------------------------------ */

exports.getMyActiveGroupActivity = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!isPositiveInt(userId)) {
      return res.status(400).json({ error: "Valid User ID is required" });
    }

    // the most recently joined activity that is not finished
    const result = await pool.query(
      `
      SELECT s.id
      FROM group_activity_participants p
      JOIN group_activity_sessions s ON s.id = p.session_id
      WHERE p.user_id = $1
        AND s.status IN ('waiting', 'ongoing')
      ORDER BY p.joined_at DESC, s.id DESC
      LIMIT 1
      `,
      [userId]
    );

    if (result.rowCount === 0) {
      return res.json({ active: false, is_host: false, session: null });
    }

    const session = await fetchSession(pool, result.rows[0].id);

    res.json({
      active: true,
      is_host: session.host_user_id === Number(userId),
      session: formatSession(session),
    });
  } catch (err) {
    console.error("Get active group activity error:", err);

    res.status(500).json({
      error: "Unable to check the active group activity",
    });
  }
};