const express = require("express");
const router = express.Router();
const groupActivityController = require("../controllers/groupActivityController");

router.post("/create", groupActivityController.createGroupActivity);
router.post("/join", groupActivityController.joinGroupActivity);
router.get("/user/:userId", groupActivityController.getUserGroupActivities);
router.get("/user/:userId/active", groupActivityController.getMyActiveGroupActivity);
router.get("/:sessionId/live", groupActivityController.getLiveSession);
router.get("/:sessionId/quiz", groupActivityController.getGroupQuiz);
router.get("/:sessionId", groupActivityController.getGroupActivityDetail);
router.post("/:sessionId/start", groupActivityController.startGroupActivity);
router.post("/:sessionId/collect", groupActivityController.updateCollection);
router.post("/:sessionId/plants",groupActivityController.savePlantsAndGenerateQuestions);
router.post("/:sessionId/answer", groupActivityController.submitQuizAnswer);
router.post("/:sessionId/finish", groupActivityController.finishGroupActivity);
router.post("/:sessionId/leave", groupActivityController.leaveGroupActivity);

module.exports = router;