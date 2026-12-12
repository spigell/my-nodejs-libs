export class Coin {
  id: string;
  symbol: string;
  decimals: number;

  constructor(id: string, symbol: string, decimals: number) {
    this.symbol = symbol;
    this.decimals = decimals;
    this.id = id;
  }

  /**
   * Converts a given amount to its decimal representation.
   * @param amount The integer amount to convert.
   * @returns The amount adjusted for the coin's decimals.
   */
  toPretty(amount: number): string {
    if (
      Number.isSafeInteger(amount) &&
      Number.isInteger(this.decimals) &&
      this.decimals >= 0 &&
      this.decimals <= 100
    ) {
      if (this.decimals === 0) return amount.toString();

      const digits = Math.abs(amount)
        .toString()
        .padStart(this.decimals + 1, '0');
      const split = digits.length - this.decimals;
      return `${amount < 0 ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
    }

    return (amount * Math.pow(10, -this.decimals)).toFixed(this.decimals);
  }

  /**
   * Converts a decimal amount back to its integer representation.
   * @param decimalAmount The decimal amount to convert.
   * @returns The integer representation of the decimal amount.
   */
  toRawAmount(decimalAmount: number): number {
    if (
      !Number.isFinite(decimalAmount) ||
      decimalAmount === 0 ||
      !Number.isSafeInteger(this.decimals)
    ) {
      return Math.round(decimalAmount * Math.pow(10, this.decimals));
    }

    const [coefficient, exponent = '0'] = decimalAmount.toString().split('e');
    return Math.round(Number(`${coefficient}e${Number(exponent) + this.decimals}`));
  }
}
