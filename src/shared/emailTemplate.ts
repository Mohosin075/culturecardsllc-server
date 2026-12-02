import { ICreateAccount, IResetPassword } from '../interfaces/emailTemplate'

const createAccount = (values: ICreateAccount) => {
  return {
    to: values.email,
    subject: `Verify your account, ${values.name}`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:center;">                   <img src="/images/logo.png" alt="Company Logo" style="width:140px; height:auto; display:block; margin:0 auto;">                 </td>               </tr>               <tr>                 <td style="padding: 40px; text-align:center;">                   <h1 style="color:#2c3e50; font-size:26px; margin:0 0 20px;">Verify Your Account</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 30px;">Hi ${values.name}, please use the code below to verify your account.</p>                   <div style="display:inline-block; font-size:32px; font-weight:bold; color:#2980b9; background:#f1f3f6; padding:20px 40px; border-radius:8px; box-shadow: inset 0 3px 6px rgba(0,0,0,0.05); margin-bottom:30px;">${values.otp}</div>                   <p style="color:#777777; font-size:14px; margin:0;">This code expires in 5 minutes. If you did not request this, please ignore this email.</p>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const resetPassword = (values: IResetPassword) => {
  return {
    to: values.email,
    subject: `Reset your password, ${values.name}`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:center;">                   <img src="/images/logo.png" alt="Company Logo" style="width:140px; height:auto; display:block; margin:0 auto;">                 </td>               </tr>               <tr>                 <td style="padding: 40px; text-align:center;">                   <h1 style="color:#2c3e50; font-size:26px; margin:0 0 20px;">Reset Your Password</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 30px;">Hi ${values.name}, please use the code below to reset your password.</p>                   <div style="display:inline-block; font-size:32px; font-weight:bold; color:#2980b9; background:#f1f3f6; padding:20px 40px; border-radius:8px; box-shadow: inset 0 3px 6px rgba(0,0,0,0.05); margin-bottom:30px;">${values.otp}</div>                   <p style="color:#777777; font-size:14px; margin:0;">This code expires in 5 minutes. If you did not request this, please ignore this email.</p>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const resendOtp = (values: {
  email: string
  name: string
  otp: string
  type: 'resetPassword' | 'createAccount'
}) => {
  const isReset = values.type === 'resetPassword'
  return {
    to: values.email,
    subject: `${isReset ? 'Password Reset' : 'Account Verification'} - New Code`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:center;">                   <img src="/images/logo.png" alt="Company Logo" style="width:140px; height:auto; display:block; margin:0 auto;">                 </td>               </tr>               <tr>                 <td style="padding: 40px; text-align:center;">                   <h1 style="color:#2c3e50; font-size:26px; margin:0 0 20px;">New ${isReset ? 'Password Reset' : 'Account Verification'} Code</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 30px;">Hi ${values.name}, you requested a new ${isReset ? 'password reset' : 'verification'} code:</p>                   <div style="display:inline-block; font-size:32px; font-weight:bold; color:#2980b9; background:#f1f3f6; padding:20px 40px; border-radius:8px; box-shadow: inset 0 3px 6px rgba(0,0,0,0.05); margin-bottom:30px;">${values.otp}</div>                   <p style="color:#777777; font-size:14px; margin:0;">This code expires in 5 minutes. Please do not share it with anyone.</p>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

export type IStaffCreateEmail = {
  name: string
  email: string
  role: string
  otp: string
}

const paymentSuccess = (values: {
  name: string
  email: string
  amount: string | number
  currency: string
  invoiceNumber?: string
  paymentDate?: Date
  nextPaymentDate?: Date
  invoiceUrl?: string
  dashboardUrl?: string
}) => {
  return {
    to: values.email,
    subject: `Payment Successful`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:center;">                   <img src="/images/logo.png" alt="Company Logo" style="width:140px; height:auto; display:block; margin:0 auto;">                 </td>               </tr>               <tr>                 <td style="padding: 40px; text-align:center;">                   <h1 style="color:#2c3e50; font-size:26px; margin:0 0 20px;">Payment Successful</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 30px;">Hi ${values.name}, your payment of <b>${values.amount} ${values.currency}</b> was successful.</p>                   ${values.invoiceNumber ? `<p style="color:#777777; font-size:14px; margin:0 0 10px;">Invoice #: ${values.invoiceNumber}</p>` : ''}                   ${values.paymentDate ? `<p style="color:#777777; font-size:14px; margin:0 0 10px;">Payment date: ${values.paymentDate.toDateString()}</p>` : ''}                   ${values.nextPaymentDate ? `<p style="color:#777777; font-size:14px; margin:0 0 20px;">Next payment date: ${values.nextPaymentDate.toDateString()}</p>` : ''}                   <div style="text-align:center; margin-top:30px;">                     ${values.invoiceUrl ? `<a href="${values.invoiceUrl}" style="background-color:#2980b9; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold; margin-right:10px;">View Invoice</a>` : ''}                     ${values.dashboardUrl ? `<a href="${values.dashboardUrl}" style="background-color:#27ae60; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Go to Dashboard</a>` : ''}                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const subscriptionWelcome = (values: {
  name: string
  email: string
  planName: string
  planPrice: number
  planInterval: string
  isTrialing: boolean
  trialDays?: number
  trialEndDate?: Date
  features?: string[]
  dashboardUrl: string
}) => {
  return {
    to: values.email,
    subject: `Welcome to ${values.planName}`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:center;">                   <img src="/images/logo.png" alt="Company Logo" style="width:140px; height:auto; display:block; margin:0 auto;">                 </td>               </tr>               <tr>                 <td style="padding: 40px; text-align:left;">                   <h1 style="color:#2c3e50; font-size:26px; margin:0 0 20px;">Welcome, ${values.name}</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 10px;">You are now subscribed to the <b>${values.planName}</b> plan.</p>                   <p style="color:#555555; font-size:16px; margin:0 0 20px;">Price: <b>$${values.planPrice} / ${values.planInterval}</b></p>                   ${values.isTrialing && values.trialDays ? `<p style="color:#555555; font-size:14px; margin:0 0 10px;">Your free trial lasts for ${values.trialDays} days.</p>` : ''}                   ${values.trialEndDate ? `<p style="color:#555555; font-size:14px; margin:0 0 20px;">Trial ends on ${values.trialEndDate.toDateString()}.</p>` : ''}                   ${values.features && values.features.length ? `<ul style="color:#555555; font-size:14px; padding-left:20px; margin:0 0 20px;">${values.features.map(f => `<li>${f}</li>`).join('')}</ul>` : ''}                   <div style="text-align:center; margin-top:30px;">                     <a href="${values.dashboardUrl}" style="background-color:#2980b9; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Go to Dashboard</a>                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const trialEnding = (values: {
  name: string
  email: string
  planName: string
  daysLeft: number
  trialEndDate: Date
  planPrice: number
  planInterval: string
  upgradeUrl: string
}) => {
  return {
    to: values.email,
    subject: `Your trial ends in ${values.daysLeft} days`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:left;">                   <h1 style="color:#2c3e50; font-size:24px; margin:0 0 20px;">Trial ending soon</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 10px;">Hi ${values.name}, your trial for the <b>${values.planName}</b> plan ends in <b>${values.daysLeft} days</b>.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 10px;">Trial end date: ${values.trialEndDate.toDateString()}.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 20px;">Continue enjoying the service for $${values.planPrice} / ${values.planInterval}.</p>                   <div style="text-align:center; margin-top:30px;">                     <a href="${values.upgradeUrl}" style="background-color:#27ae60; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Upgrade Now</a>                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const paymentFailed = (values: {
  name: string
  email: string
  planName: string
  amount: string | number
  currency: string
  failureReason: string
  retryDate: Date
  updatePaymentUrl: string
  dashboardUrl: string
}) => {
  return {
    to: values.email,
    subject: `Payment Failed`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:left;">                   <h1 style="color:#c0392b; font-size:24px; margin:0 0 20px;">Payment failed</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 10px;">Hi ${values.name}, we were unable to process your payment of <b>${values.amount} ${values.currency}</b> for the <b>${values.planName}</b> plan.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 10px;">Reason: ${values.failureReason}</p>                   <p style="color:#555555; font-size:14px; margin:0 0 20px;">We will retry the payment on ${values.retryDate.toDateString()}.</p>                   <div style="text-align:center; margin-top:30px;">                     <a href="${values.updatePaymentUrl}" style="background-color:#e67e22; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold; margin-right:10px;">Update Payment Method</a>                     <a href="${values.dashboardUrl}" style="background-color:#2980b9; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Go to Dashboard</a>                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const subscriptionCanceled = (values: {
  name: string
  email: string
  planName: string
  canceledAt: Date
  accessUntil: Date
  feedbackUrl: string
  reactivateUrl: string
}) => {
  return {
    to: values.email,
    subject: `Your subscription has been canceled`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:left;">                   <h1 style="color:#2c3e50; font-size:24px; margin:0 0 20px;">Subscription canceled</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 10px;">Hi ${values.name}, your <b>${values.planName}</b> subscription was canceled on ${values.canceledAt.toDateString()}.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 20px;">You will continue to have access until ${values.accessUntil.toDateString()}.</p>                   <div style="text-align:center; margin-top:30px;">                     <a href="${values.feedbackUrl}" style="background-color:#95a5a6; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold; margin-right:10px;">Give Feedback</a>                     <a href="${values.reactivateUrl}" style="background-color:#27ae60; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Reactivate Subscription</a>                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

const planChange = (values: {
  name: string
  email: string
  newPlanName: string
  newPlanPrice: number
  planInterval: string
  isUpgrade: boolean
  priceDifference: number
  prorationNote: string
  features?: string[]
  dashboardUrl: string
  billingUrl: string
}) => {
  return {
    to: values.email,
    subject: `Your subscription has been updated`,
    html: `     <body style="margin:0; padding:0; background-color:#f4f5f7; font-family: Arial, sans-serif;">       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7; padding: 20px 0;">         <tr>           <td align="center">             <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.08);">               <tr>                 <td style="padding: 30px; text-align:left;">                   <h1 style="color:#2c3e50; font-size:24px; margin:0 0 20px;">Subscription ${values.isUpgrade ? 'upgraded' : 'updated'}</h1>                   <p style="color:#555555; font-size:16px; margin:0 0 10px;">Hi ${values.name}, your subscription has been updated to the <b>${values.newPlanName}</b> plan.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 10px;">New price: $${values.newPlanPrice} / ${values.planInterval}.</p>                   <p style="color:#555555; font-size:14px; margin:0 0 20px;">${values.prorationNote}</p>                   ${values.features && values.features.length ? `<ul style="color:#555555; font-size:14px; padding-left:20px; margin:0 0 20px;">${values.features.map(f => `<li>${f}</li>`).join('')}</ul>` : ''}                   <div style="text-align:center; margin-top:30px;">                     <a href="${values.dashboardUrl}" style="background-color:#2980b9; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold; margin-right:10px;">Go to Dashboard</a>                     <a href="${values.billingUrl}" style="background-color:#27ae60; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">Manage Billing</a>                   </div>                 </td>               </tr>               <tr>                 <td style="background:#f9fafc; padding:20px; text-align:center; font-size:12px; color:#999999;">
                                  </td>               </tr>             </table>           </td>         </tr>       </table>     </body>
    `,
  }
}

export const emailTemplate = {
  createAccount,
  resetPassword,
  resendOtp,
  paymentSuccess,
  subscriptionWelcome,
  trialEnding,
  paymentFailed,
  subscriptionCanceled,
  planChange,
}
