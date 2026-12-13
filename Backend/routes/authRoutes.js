const router = require("express").Router();
const authController = require("../controllers/authController");
const verifyAuth = require("../middleware/auth");

router.get("/verify", authController.verifyEmail); 

router.post("/register", authController.register);
router.post("/login", authController.login);
router.post("/resend-verification", authController.resendVerification);
router.get("/session", verifyAuth, authController.session);

router.get("/admin-dashboard", verifyAuth, verifyAuth.requireRole("admin"), (req, res) => {
  res.json({ message: "Welcome to the admin dashboard!" });
});

module.exports = router;
