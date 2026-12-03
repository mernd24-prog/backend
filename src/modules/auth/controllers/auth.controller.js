const { okResponse } = require("../../../shared/http/reply");
const { AuthService } = require("../services/auth.service");
const { getRequestInfo } = require("../../../shared/tools/request");
const { getCurrentUser } = require("../../../shared/auth/current-user");

class AuthController {
  constructor({ authService = new AuthService() } = {}) {
    this.authService = authService;
  }

  register = async (req, res) => {
    const result = await this.authService.register(req.body, getRequestInfo(req));
    res.status(201).json(okResponse(result, { message: result?.message }));
  };

  registerWithOtp = async (req, res) => {
    const result = await this.authService.registerWithOtp(req.body, getRequestInfo(req));
    res.status(201).json(okResponse(result, { message: result?.message }));
  };
 
  buyerOtpAuth = async (req, res) => {
    const result = await this.authService.buyerOtpAuth(
      req.body,
      getRequestInfo(req),
    );

    const isNewRegistration =
      Boolean(req.body.otp) &&
      result?.otpAuth?.action === "register";

    res
      .status(isNewRegistration ? 201 : 200)
      .json(okResponse(result));
  };

  verifyRegistration = async (req, res) => {
    const result = await this.authService.verifyRegistration(req.body, getRequestInfo(req));
    res.status(201).json(okResponse(result, { message: result?.message }));
  };

  login = async (req, res) => {
    const result = await this.authService.login(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  customerLogin = async (req, res) => {
    const result = await this.authService.login(req.body, getRequestInfo(req), {
      requireBuyer: true,
    });
    res.json(okResponse(result));
  };

  influencerLogin = async (req, res) => {
    const result = await this.authService.loginInfluencer(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  influencerRegistrationInvite = async (req, res) => {
    const result = await this.authService.getInfluencerRegistrationInvite(req.params.inviteCode);
    res.json(okResponse(result));
  };

  influencerRegister = async (req, res) => {
    const result = await this.authService.registerInfluencerAssociate(req.body);
    res.status(201).json(okResponse(result, { message: result.message }));
  };

  influencerForgotPassword = async (req, res) => {
    const result = await this.authService.influencerForgotPassword(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  influencerVerifyResetOtp = async (req, res) => {
    const result = await this.authService.influencerVerifyResetOtp(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  influencerResetPassword = async (req, res) => {
    const result = await this.authService.influencerResetPassword(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  refresh = async (req, res) => {
    const result = await this.authService.refreshToken(req.body.refreshToken, getRequestInfo(req));
    res.json(okResponse(result));
  };

  customerRefresh = async (req, res) => {
    const result = await this.authService.refreshToken(
      req.body.refreshToken,
      getRequestInfo(req),
      { requireBuyer: true },
    );
    res.json(okResponse(result));
  };

  socialLogin = async (req, res) => {
    const result = await this.authService.socialLogin(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  androidFirebaseLogin = async (req, res) => {
    const result = await this.authService.androidFirebaseLogin(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  sendOtp = async (req, res) => {
    const result = await this.authService.sendOtp(req.body, getRequestInfo(req));
    res.json(okResponse(result, { message: result?.message }));
  };

  verifyOtp = async (req, res) => {
    const portal = req.recoveryPortal;
    const payload = portal ? { ...req.body, purpose: "forgot_password" } : req.body;
    const result = await this.authService.verifyOtp(payload, getRequestInfo(req), portal);
    res.json(okResponse(result));
  };

  resendOtp = async (req, res) => {
    const result = await this.authService.resendOtp(req.body, getRequestInfo(req));
    res.json(okResponse(result));
  };

  sendProfileEmailOtp = async (req, res) => {
    const actor = getCurrentUser(req);
    const result = await this.authService.sendProfileEmailOtp(actor.userId, req.body, getRequestInfo(req));
    res.json(okResponse(result, { message: result?.message }));
  };

  verifyProfileEmailOtp = async (req, res) => {
    const actor = getCurrentUser(req);
    const result = await this.authService.verifyProfileEmailOtp(actor.userId, req.body, getRequestInfo(req));
    res.json(okResponse(result, { message: result?.message }));
  };

  forgotPassword = async (req, res) => {
    const result = await this.authService.forgotPassword(req.body, getRequestInfo(req), req.recoveryPortal);
    res.json(okResponse(result));
  };

  resetPassword = async (req, res) => {
    const result = await this.authService.resetPassword(req.body, getRequestInfo(req), req.recoveryPortal);
    res.json(okResponse(result));
  };

  changePassword = async (req, res) => {
    const payload = { ...req.body, userId: req.auth.sub };
    const result = await this.authService.changePassword(payload, getRequestInfo(req));
    res.json(okResponse(result));
  };

  status = async (req, res) => {
    const result = await this.authService.getAuthStatus(req.auth.sub);
    res.json(okResponse(result));
  };
}

module.exports = { AuthController };
